/**
 * Linux detached execution (`--detach`) and lifecycle management (`--status`, `--stop`, `--logs`).
 *
 * Design & security invariants:
 * - Does not create systemd units, cron jobs, or reboot persistence.
 * - Interactive enrollment and local authorization finish in the foreground before detaching.
 * - Credentials/tokens are never placed in child argv, state files, or log output.
 * - Detached workers validate a short-lived, 0600-protected one-time handoff file so
 *   `--_detached-worker` cannot be abused to bypass interactive authorization (e.g. for `--lab-mode`).
 * - Process inspection verifies both PID liveness and BRC process identity (cmdline + Linux
 *   `/proc/<pid>/stat` start ticks) to avoid acting on unrelated recycled PIDs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

export const DETACH_WORKER_FLAG = '--_detached-worker';
export const DETACH_NONCE_ENV = 'BRC_DETACH_NONCE';
const HANDOFF_MAX_AGE_MS = 30_000;

export interface DetachedAgentRecord {
  pid: number;
  procStartTicks?: string;
  winCreationDate?: string;
  mode: 'standard' | 'lab';
  profile?: string;
  relayState?: string;
  authorizedCapabilities?: string[];
  effectiveAllowedDirectories?: string[];
  name: string;
  relayUrl: string;
  deviceId: string;
  version: string;
  startedAt: string;
  logFile: string;
  cliPath: string;
  argvSummary: string[];
}

export interface DetachPaths {
  homeDir: string;
  runDir: string;
  logsDir: string;
  stateFile: string;
  handoffFile: string;
  logFile: string;
}

export interface DetachHandoffPayload {
  nonce: string;
  mode: 'standard' | 'lab';
  createdAt: number;
  parentPid: number;
}

export interface ProcessInspector {
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  readProcStartTicks?: (pid: number) => string | undefined;
  readProcCmdline?: (pid: number) => string | undefined;
  readWinProcInfo?: (pid: number) => { creationDate?: string; commandLine?: string } | undefined;
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
}

export function getDetachPaths(brcHome?: string): DetachPaths {
  const homeDir = brcHome ?? process.env.BRC_HOME ?? path.join(os.homedir(), '.brc');
  const runDir = path.join(homeDir, 'run');
  const logsDir = path.join(homeDir, 'logs');
  return {
    homeDir,
    runDir,
    logsDir,
    stateFile: path.join(runDir, 'agent.json'),
    handoffFile: path.join(runDir, 'detach-handoff.json'),
    logFile: path.join(logsDir, 'agent.log'),
  };
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  }
}

function writePrivateJsonAtomic(filePath: string, data: unknown): void {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  }
  fs.renameSync(tmp, filePath);
}

/** Redact bearer tokens, CLI --token values, env BRC_TOKEN, and JSON token fields. */
export function redactSecrets(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(--token(?:=|\s+))(\S+)/gi, '$1[REDACTED]')
    .replace(/(BRC_TOKEN\s*=\s*)(\S+)/gi, '$1[REDACTED]')
    .replace(/("?(?:deviceToken|token|authorization|secret|apiKey|password)"?\s*[:=]\s*"?)([^"\s,}]+)/gi, '$1[REDACTED]');
}

export function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/** Parse field 22 (starttime in clock ticks) from Linux `/proc/<pid>/stat`. */
export function parseLinuxStatStartTicks(statContent: string): string | undefined {
  const closeParen = statContent.lastIndexOf(')');
  if (closeParen < 0) return undefined;
  const rest = statContent.slice(closeParen + 1).trim().split(/\s+/);
  // Field 3 is rest[0], so field 22 (starttime) is index 19.
  return rest[19] && /^\d+$/.test(rest[19]) ? rest[19] : undefined;
}

export function readLinuxProcStartTicks(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return parseLinuxStatStartTicks(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return undefined;
  }
}

export function readLinuxProcCmdline(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return raw.replace(/\0+/g, ' ').trim();
  } catch {
    return undefined;
  }
}

export function readWindowsProcInfo(pid: number): { creationDate?: string; commandLine?: string } | undefined {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { @{ c = [string]$p.CreationDate; l = [string]$p.CommandLine } | ConvertTo-Json -Compress }`,
      ],
      { encoding: 'utf8', timeout: 4000, windowsHide: true },
    ).trim();
    if (!out) return undefined;
    const parsed = JSON.parse(out) as { c?: string; l?: string };
    return {
      creationDate: parsed.c || undefined,
      commandLine: parsed.l || undefined,
    };
  } catch {
    return undefined;
  }
}

export function isMatchingBrcProcess(record: DetachedAgentRecord, inspector: ProcessInspector = {}): boolean {
  const plat = inspector.platform ?? process.platform;
  const isAlive = inspector.isAlive ?? defaultIsAlive;
  if (!isAlive(record.pid)) return false;

  if (plat === 'linux') {
    const readTicks = inspector.readProcStartTicks ?? readLinuxProcStartTicks;
    if (record.procStartTicks) {
      const currentTicks = readTicks(record.pid);
      if (!currentTicks || currentTicks !== record.procStartTicks) return false;
    }
    const readCmd = inspector.readProcCmdline ?? readLinuxProcCmdline;
    const cmdline = readCmd(record.pid);
    if (cmdline !== undefined) {
      const lower = cmdline.toLowerCase();
      const cliBase = path.basename(record.cliPath || 'cli.js').toLowerCase();
      const looksLikeBrc =
        lower.includes(DETACH_WORKER_FLAG) ||
        /(?:^|[\\/\s])brc(?:\s|$)/.test(lower) ||
        lower.includes('brc-lab-agent') ||
        lower.includes('brc-agent') ||
        (lower.includes('node') && lower.includes(cliBase));
      if (!looksLikeBrc) return false;
    }
  } else if (plat === 'win32') {
    const readWin = inspector.readWinProcInfo ?? readWindowsProcInfo;
    const info = readWin(record.pid);
    if (info) {
      if (record.winCreationDate && info.creationDate && info.creationDate !== record.winCreationDate) {
        return false;
      }
      if (info.commandLine) {
        const lower = info.commandLine.toLowerCase();
        const cliBase = path.basename(record.cliPath || 'cli.js').toLowerCase();
        const looksLikeBrc =
          lower.includes(DETACH_WORKER_FLAG) ||
          lower.includes('brc-lab-agent') ||
          lower.includes('brc-agent') ||
          (lower.includes('node') && lower.includes(cliBase));
        if (!looksLikeBrc) return false;
      }
    }
  }
  return true;
}

export function readDetachedRecord(paths: DetachPaths = getDetachPaths()): DetachedAgentRecord | null {
  try {
    if (!fs.existsSync(paths.stateFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
    if (!parsed || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid)) return null;
    return parsed as DetachedAgentRecord;
  } catch {
    return null;
  }
}

export function removeStateFileIfUnownedOrMatching(
  paths: DetachPaths = getDetachPaths(),
  expectedPid?: number,
): boolean {
  try {
    if (!fs.existsSync(paths.stateFile)) return false;
    if (expectedPid !== undefined) {
      const current = readDetachedRecord(paths);
      if (current && current.pid !== expectedPid) return false;
    }
    fs.unlinkSync(paths.stateFile);
    return true;
  } catch {
    return false;
  }
}

export type InspectedState =
  | { state: 'none' }
  | { state: 'running'; record: DetachedAgentRecord }
  | { state: 'stale'; record: DetachedAgentRecord; cleaned: boolean };

export function inspectDetachedInstance(
  paths: DetachPaths = getDetachPaths(),
  inspector: ProcessInspector = {},
  cleanStale = true,
): InspectedState {
  const record = readDetachedRecord(paths);
  if (!record) return { state: 'none' };
  if (isMatchingBrcProcess(record, inspector)) {
    return { state: 'running', record };
  }
  const cleaned = cleanStale ? removeStateFileIfUnownedOrMatching(paths, record.pid) : false;
  return { state: 'stale', record, cleaned };
}

export function validateDetachLaunch(args: readonly string[], platform: NodeJS.Platform): void {
  if (!args.includes('--detach')) return;
  if (platform !== 'linux' && platform !== 'win32' && platform !== 'darwin') {
    throw new Error(`--detach is not supported on platform "${platform}".`);
  }
  const incompatible = [
    '--install-service',
    '--uninstall-service',
    '--logout',
    '--forget-relay',
    '--status',
    '--stop',
    '--logs',
    '--list-plugins',
    '--add-plugin',
    '--remove-plugin',
    '--enable-plugin',
    '--disable-plugin',
    '--update-plugins',
  ];
  if (incompatible.some((flag) => args.includes(flag))) {
    throw new Error('--detach cannot be combined with service installation, logout, plugin management, or lifecycle commands.');
  }
}

/** Build sanitized child CLI arguments for `--detach` (never includes `--token`). */
export function buildDetachedChildArgs(
  cliPath: string,
  originalArgv: readonly string[],
  resolved: { relayUrl: string; name: string; deviceId: string; labMode: boolean },
): { childArgs: string[]; argvSummary: string[] } {
  const args: string[] = [
    cliPath,
    DETACH_WORKER_FLAG,
    '--non-interactive',
    '--no-browser',
    '--relay', resolved.relayUrl,
    '--name', resolved.name,
    '--device-id', resolved.deviceId,
  ];
  if (resolved.labMode) args.push('--lab-mode');

  const passthroughFlags = new Set(['--no-plugins', '--debug', '--compact', '--verbose', '--unrestricted']);
  for (let i = 0; i < originalArgv.length; i++) {
    const a = originalArgv[i];
    if (passthroughFlags.has(a)) {
      if (!args.includes(a)) args.push(a);
    } else if (a === '--allow-dir' && !resolved.labMode && originalArgv[i + 1]) {
      args.push('--allow-dir', originalArgv[++i]);
    }
  }

  const argvSummary = args.slice(1).filter((a) => a !== DETACH_WORKER_FLAG);
  return { childArgs: args, argvSummary };
}

export function createDetachHandoff(
  mode: 'standard' | 'lab',
  paths: DetachPaths = getDetachPaths(),
): DetachHandoffPayload {
  const payload: DetachHandoffPayload = {
    nonce: crypto.randomBytes(24).toString('hex'),
    mode,
    createdAt: Date.now(),
    parentPid: process.pid,
  };
  writePrivateJsonAtomic(paths.handoffFile, payload);
  return payload;
}

export function consumeDetachHandoff(
  expectedMode: 'standard' | 'lab',
  envNonce: string | undefined,
  paths: DetachPaths = getDetachPaths(),
  now = Date.now(),
): void {
  let raw: string;
  try {
    raw = fs.readFileSync(paths.handoffFile, 'utf8');
  } catch {
    throw new Error('Detached worker launch rejected: missing local authorization handoff.');
  } finally {
    try { fs.unlinkSync(paths.handoffFile); } catch { /* already gone */ }
  }

  let payload: DetachHandoffPayload;
  try {
    payload = JSON.parse(raw) as DetachHandoffPayload;
  } catch {
    throw new Error('Detached worker launch rejected: invalid handoff record.');
  }

  if (!envNonce || typeof payload.nonce !== 'string' || payload.nonce.length < 16) {
    throw new Error('Detached worker launch rejected: missing authorization nonce.');
  }
  const a = Buffer.from(envNonce, 'utf8');
  const b = Buffer.from(payload.nonce, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('Detached worker launch rejected: authorization nonce mismatch.');
  }
  if (typeof payload.createdAt !== 'number' || now - payload.createdAt > HANDOFF_MAX_AGE_MS || now + 5_000 < payload.createdAt) {
    throw new Error('Detached worker launch rejected: authorization handoff expired.');
  }
  if (payload.mode !== expectedMode) {
    throw new Error('Detached worker launch rejected: execution mode mismatch.');
  }
}

export function registerDetachedProcess(
  info: Omit<DetachedAgentRecord, 'pid' | 'procStartTicks' | 'winCreationDate' | 'startedAt' | 'logFile'>,
  paths: DetachPaths = getDetachPaths(),
  inspector: ProcessInspector = {},
): DetachedAgentRecord {
  const readTicks = inspector.readProcStartTicks ?? readLinuxProcStartTicks;
  const readWin = inspector.readWinProcInfo ?? readWindowsProcInfo;
  const winInfo = (inspector.platform ?? process.platform) === 'win32' ? readWin(process.pid) : undefined;
  const record: DetachedAgentRecord = {
    ...info,
    pid: process.pid,
    procStartTicks: readTicks(process.pid),
    ...(winInfo?.creationDate ? { winCreationDate: winInfo.creationDate } : {}),
    startedAt: new Date().toISOString(),
    logFile: paths.logFile,
  };
  writePrivateJsonAtomic(paths.stateFile, record);
  return record;
}

export interface InstanceLockRecord {
  pid: number;
  deviceId: string;
  name?: string;
  mode: 'standard' | 'lab';
  detached: boolean;
  procStartTicks?: string;
  winCreationDate?: string;
  startedAt: string;
  cliPath?: string;
}

export interface InstanceLockResult {
  acquired: boolean;
  lockFile: string;
  owner?: InstanceLockRecord;
  release?: () => void;
}

export function getInstanceLockPath(deviceId: string, paths: DetachPaths = getDetachPaths()): string {
  const safeId = deviceId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'default';
  return path.join(paths.runDir, `instance-${safeId}.lock`);
}

function readInstanceLockRecord(lockFile: string): InstanceLockRecord | null {
  try {
    if (!fs.existsSync(lockFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (!parsed || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid)) return null;
    return parsed as InstanceLockRecord;
  } catch {
    return null;
  }
}

function isLockRecordActive(record: InstanceLockRecord, inspector: ProcessInspector = {}): boolean {
  const asDetached: DetachedAgentRecord = {
    pid: record.pid,
    procStartTicks: record.procStartTicks,
    winCreationDate: record.winCreationDate,
    mode: record.mode ?? 'standard',
    name: record.name ?? '',
    relayUrl: '',
    deviceId: record.deviceId,
    version: '',
    startedAt: record.startedAt ?? '',
    logFile: '',
    cliPath: record.cliPath ?? 'cli.js',
    argvSummary: [],
  };
  return isMatchingBrcProcess(asDetached, inspector);
}

/** Check whether another BRC process currently holds the single-instance lock for `deviceId`. */
export function inspectInstanceLock(
  deviceId: string,
  paths: DetachPaths = getDetachPaths(),
  inspector: ProcessInspector = {},
  cleanStale = true,
): { active: boolean; lockFile: string; owner?: InstanceLockRecord } {
  const lockFile = getInstanceLockPath(deviceId, paths);
  if (!fs.existsSync(lockFile)) return { active: false, lockFile };
  const owner = readInstanceLockRecord(lockFile);
  if (!owner) {
    try {
      const st = fs.statSync(lockFile);
      // Freshly created lock still being written by another process: treat as active.
      if (Date.now() - st.mtimeMs < 2_000) return { active: true, lockFile };
      if (cleanStale) fs.unlinkSync(lockFile);
    } catch { /* ignore */ }
    return { active: false, lockFile };
  }
  if (owner.pid === process.pid) return { active: true, lockFile, owner };
  if (isLockRecordActive(owner, inspector)) {
    return { active: true, lockFile, owner };
  }
  if (cleanStale) {
    try {
      const current = readInstanceLockRecord(lockFile);
      if (!current || current.pid === owner.pid) fs.unlinkSync(lockFile);
    } catch { /* ignore */ }
  }
  return { active: false, lockFile };
}

/**
 * Atomically acquire a cross-platform single-instance lock for `deviceId` (Windows, Linux, macOS, Termux).
 * Uses `O_CREAT | O_EXCL` so two concurrent launches cannot both succeed, and automatically cleans up
 * stale locks left behind by crashed processes.
 */
export function acquireInstanceLock(opts: {
  deviceId: string;
  name?: string;
  mode: 'standard' | 'lab';
  detached: boolean;
  cliPath?: string;
  paths?: DetachPaths;
  inspector?: ProcessInspector;
}): InstanceLockResult {
  const paths = opts.paths ?? getDetachPaths();
  const inspector = opts.inspector ?? {};
  const lockFile = getInstanceLockPath(opts.deviceId, paths);
  ensurePrivateDir(paths.runDir);

  const readTicks = inspector.readProcStartTicks ?? readLinuxProcStartTicks;
  const readWin = inspector.readWinProcInfo ?? readWindowsProcInfo;
  const plat = inspector.platform ?? process.platform;
  const winInfo = plat === 'win32' ? readWin(process.pid) : undefined;
  const record: InstanceLockRecord = {
    pid: process.pid,
    deviceId: opts.deviceId,
    name: opts.name,
    mode: opts.mode,
    detached: opts.detached,
    procStartTicks: readTicks(process.pid),
    ...(winInfo?.creationDate ? { winCreationDate: winInfo.creationDate } : {}),
    startedAt: new Date().toISOString(),
    cliPath: opts.cliPath,
  };

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        const current = readInstanceLockRecord(lockFile);
        if (current && current.pid !== process.pid) return;
        fs.unlinkSync(lockFile);
      } catch { /* already removed */ }
    };
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(
        lockFile,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600,
      );
      try {
        fs.writeFileSync(fd, JSON.stringify(record, null, 2) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      if (process.platform !== 'win32') {
        try { fs.chmodSync(lockFile, 0o600); } catch { /* best effort */ }
      }
      return { acquired: true, lockFile, owner: record, release: makeRelease() };
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      const inspected = inspectInstanceLock(opts.deviceId, paths, inspector, true);
      if (inspected.active) {
        if (inspected.owner?.pid === process.pid) {
          return { acquired: true, lockFile, owner: inspected.owner, release: makeRelease() };
        }
        return { acquired: false, lockFile, owner: inspected.owner };
      }
      // Stale lock was cleaned; retry atomic creation.
    }
  }

  const finalOwner = readInstanceLockRecord(lockFile) ?? undefined;
  return { acquired: false, lockFile, owner: finalOwner };
}

export interface LaunchDetachedResult {
  ok: boolean;
  record?: DetachedAgentRecord;
  cleanedStalePid?: number;
  error?: string;
  logTail?: string;
}

export async function launchDetachedAgent(opts: {
  cliPath: string;
  originalArgv: readonly string[];
  relayUrl: string;
  name: string;
  deviceId: string;
  labMode: boolean;
  manualToken?: string;
  paths?: DetachPaths;
  startupTimeoutMs?: number;
  inspector?: ProcessInspector;
}): Promise<LaunchDetachedResult> {
  const paths = opts.paths ?? getDetachPaths();
  const inspector = opts.inspector ?? {};
  const existing = inspectDetachedInstance(paths, inspector, true);
  if (existing.state === 'running') {
    return {
      ok: false,
      error: `A detached BRC agent is already running (PID ${existing.record.pid}, mode: ${existing.record.mode}, device: "${existing.record.name}"). Use --status to inspect or --stop before starting another instance.`,
    };
  }
  const existingLock = inspectInstanceLock(opts.deviceId, paths, inspector, true);
  if (existingLock.active && existingLock.owner?.pid !== process.pid) {
    const ownerDesc = existingLock.owner
      ? `PID ${existingLock.owner.pid}, ${existingLock.owner.detached ? 'detached' : 'foreground'}`
      : 'another process';
    return {
      ok: false,
      error: `A BRC agent is already running for device "${opts.name}" [${opts.deviceId}] (${ownerDesc}). Stop it before starting another instance.`,
    };
  }
  const cleanedStalePid = existing.state === 'stale' ? existing.record.pid : undefined;

  ensurePrivateDir(paths.runDir);
  ensurePrivateDir(paths.logsDir);

  const handoff = createDetachHandoff(opts.labMode ? 'lab' : 'standard', paths);
  const { childArgs } = buildDetachedChildArgs(opts.cliPath, opts.originalArgv, {
    relayUrl: opts.relayUrl,
    name: opts.name,
    deviceId: opts.deviceId,
    labMode: opts.labMode,
  });

  const logFd = fs.openSync(paths.logFile, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY, 0o600);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(paths.logFile, 0o600); } catch { /* best effort */ }
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    BRC_HOME: paths.homeDir,
    [DETACH_NONCE_ENV]: handoff.nonce,
  };
  if (opts.manualToken) {
    childEnv.BRC_TOKEN = opts.manualToken;
  }

  let childExited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  const child = spawn(process.execPath, childArgs, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
    env: childEnv,
  });
  child.once('exit', (code, signal) => {
    childExited = true;
    exitCode = code;
    exitSignal = signal;
  });

  const timeoutMs = opts.startupTimeoutMs ?? 6000;
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      if (childExited) {
        try { fs.unlinkSync(paths.handoffFile); } catch { /* ignore */ }
        removeStateFileIfUnownedOrMatching(paths, child.pid);
        const tail = readDetachedLogs(20, paths);
        return {
          ok: false,
          cleanedStalePid,
          error: `Detached agent exited during startup (code: ${exitCode ?? 'null'}, signal: ${exitSignal ?? 'none'}).`,
          logTail: tail.text,
        };
      }
      const rec = readDetachedRecord(paths);
      if (rec && rec.pid === child.pid && isMatchingBrcProcess(rec, inspector)) {
        child.unref();
        return { ok: true, record: rec, cleanedStalePid };
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    // Timeout waiting for ready marker: check whether child is still alive.
    if (child.pid && defaultIsAlive(child.pid)) {
      const rec = readDetachedRecord(paths);
      if (rec && rec.pid === child.pid) {
        child.unref();
        return { ok: true, record: rec, cleanedStalePid };
      }
      // Terminate the uninitialized child so a timed-out launch never leaks a duplicate background worker.
      try {
        const sendSignal = inspector.sendSignal ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
        sendSignal(child.pid, 'SIGTERM');
        await new Promise((r) => setTimeout(r, 200));
        if (defaultIsAlive(child.pid)) sendSignal(child.pid, 'SIGKILL');
      } catch { /* already exited */ }
      removeStateFileIfUnownedOrMatching(paths, child.pid);
    }
    try { fs.unlinkSync(paths.handoffFile); } catch { /* ignore */ }
    return {
      ok: false,
      cleanedStalePid,
      error: `Timed out after ${timeoutMs}ms waiting for detached agent to initialize.`,
      logTail: readDetachedLogs(20, paths).text,
    };
  } finally {
    try { fs.closeSync(logFd); } catch { /* ignore */ }
  }
}

export function formatUptime(startedAtIso: string, nowMs = Date.now()): string {
  const start = Date.parse(startedAtIso);
  if (!Number.isFinite(start)) return 'unknown';
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

export function updateDetachedRelayState(
  relayState: string,
  paths: DetachPaths = getDetachPaths(),
): void {
  try {
    const current = readDetachedRecord(paths);
    if (!current || current.pid !== process.pid) return;
    writePrivateJsonAtomic(paths.stateFile, { ...current, relayState });
  } catch { /* best effort */ }
}

export function getDetachedStatus(
  paths: DetachPaths = getDetachPaths(),
  inspector: ProcessInspector = {},
): { running: boolean; staleCleaned: boolean; record?: DetachedAgentRecord; message: string } {
  const inspected = inspectDetachedInstance(paths, inspector, true);
  if (inspected.state === 'none') {
    return {
      running: false,
      staleCleaned: false,
      message: `Status: stopped (no detached BRC agent recorded in ${paths.stateFile})`,
    };
  }
  if (inspected.state === 'stale') {
    return {
      running: false,
      staleCleaned: inspected.cleaned,
      record: inspected.record,
      message: `Status: stopped (removed stale process record for PID ${inspected.record.pid})`,
    };
  }
  const r = inspected.record;
  const relayState = r.relayState ?? detectRelayStateFromLog(paths);
  const profileLabel = r.profile
    ? `${r.profile}${r.authorizedCapabilities?.length ? ` (${r.authorizedCapabilities.join(', ')})` : ''}`
    : (r.mode === 'lab' ? 'lab-networking' : 'standard');
  const lines = [
    `Status:   running (detached)`,
    `PID:      ${r.pid}`,
    `Mode:     ${r.mode === 'lab' ? 'LAB (temporary / scope + authorized networking)' : 'STANDARD'}`,
    `Profile:  ${profileLabel}`,
    `Relay:    ${r.relayUrl} (${relayState})`,
    `Device:   ${r.name} [${r.deviceId}]`,
    `Version:  ${r.version}`,
    `Started:  ${r.startedAt} (uptime ${formatUptime(r.startedAt)})`,
    `Log:      ${r.logFile}`,
  ];
  return { running: true, staleCleaned: false, record: r, message: lines.join('\n') };
}

/** Infer observable relay connection state from the tail of the detached agent log. */
export function detectRelayStateFromLog(paths: DetachPaths = getDetachPaths()): string {
  try {
    if (!fs.existsSync(paths.logFile)) return 'unknown';
    const raw = fs.readFileSync(paths.logFile, 'utf8');
    const lines = raw.split(/\r?\n/).slice(-60).reverse();
    for (const line of lines) {
      const l = line.toLowerCase();
      if (l.includes('connected') && !l.includes('disconnected') && !l.includes('reconnecting')) return 'connected';
      if (l.includes('reconnect')) return 'reconnecting';
      if (l.includes('unauthorized') || l.includes('re-pairing')) return 'auth required';
      if (l.includes('disconnected') || l.includes('closed') || l.includes('error')) return 'disconnected';
    }
    return 'starting';
  } catch {
    return 'unknown';
  }
}

export async function stopDetachedAgent(
  paths: DetachPaths = getDetachPaths(),
  opts: { graceMs?: number; pollMs?: number; inspector?: ProcessInspector } = {},
): Promise<{ stopped: boolean; forced: boolean; staleCleaned: boolean; pid?: number; message: string }> {
  const inspector = opts.inspector ?? {};
  const inspected = inspectDetachedInstance(paths, inspector, true);
  if (inspected.state === 'none') {
    return { stopped: false, forced: false, staleCleaned: false, message: 'No detached BRC agent is currently running.' };
  }
  if (inspected.state === 'stale') {
    return {
      stopped: false,
      forced: false,
      staleCleaned: inspected.cleaned,
      pid: inspected.record.pid,
      message: `No running detached BRC agent found (cleaned up stale record for PID ${inspected.record.pid}).`,
    };
  }

  const record = inspected.record;
  const sendSignal = inspector.sendSignal ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const graceMs = opts.graceMs ?? 5000;
  const pollMs = opts.pollMs ?? 100;

  try {
    sendSignal(record.pid, 'SIGTERM');
  } catch (err: any) {
    if (err?.code === 'ESRCH') {
      removeStateFileIfUnownedOrMatching(paths, record.pid);
      return { stopped: true, forced: false, staleCleaned: true, pid: record.pid, message: `Detached BRC agent (PID ${record.pid}) had already exited; cleaned up state file.` };
    }
    throw err;
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isMatchingBrcProcess(record, inspector)) {
      removeStateFileIfUnownedOrMatching(paths, record.pid);
      return { stopped: true, forced: false, staleCleaned: false, pid: record.pid, message: `Stopped detached BRC agent (PID ${record.pid}) gracefully.` };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  // Only escalate to SIGKILL if the PID is still verified to be our BRC process.
  if (isMatchingBrcProcess(record, inspector)) {
    try {
      sendSignal(record.pid, 'SIGKILL');
    } catch (err: any) {
      if (err?.code !== 'ESRCH') throw err;
    }
    await new Promise((r) => setTimeout(r, Math.min(250, pollMs * 2)));
  }
  removeStateFileIfUnownedOrMatching(paths, record.pid);
  return {
    stopped: true,
    forced: true,
    staleCleaned: false,
    pid: record.pid,
    message: `Detached BRC agent (PID ${record.pid}) did not exit within ${graceMs}ms and was terminated with SIGKILL.`,
  };
}

export function readDetachedLogs(
  lines = 50,
  paths: DetachPaths = getDetachPaths(),
): { exists: boolean; logFile: string; text: string } {
  const safeLines = Math.max(1, Math.min(2000, Math.floor(lines || 50)));
  if (!fs.existsSync(paths.logFile)) {
    return {
      exists: false,
      logFile: paths.logFile,
      text: `No detached agent log found at ${paths.logFile}.`,
    };
  }
  const raw = fs.readFileSync(paths.logFile, 'utf8');
  const all = raw.split(/\r?\n/);
  if (all.length && all[all.length - 1] === '') all.pop();
  const tail = all.slice(-safeLines).join('\n').trimEnd();
  return {
    exists: true,
    logFile: paths.logFile,
    text: redactSecrets(tail),
  };
}
