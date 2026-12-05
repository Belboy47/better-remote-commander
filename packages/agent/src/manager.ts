/**
 * Interactive terminal manager for Better Remote Commander (`brc`).
 *
 * Visual style inspired by C-Tunnel's clean terminal UI:
 * - Bold ASCII logo + subtle subtitle + double-line Unicode rules (═)
 * - Aligned KV status block (gray labels, bold/colored values)
 * - Clean aligned `n) Title  description` hierarchical menus
 * - Consistent [OK] / [!] / [X] / [*] status prefixes
 * - Instant single-keypress selection (no Enter needed in a TTY) + screen clear on transitions
 */
import os from 'node:os';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { terminalColors } from './terminal-ui.js';
import { normalizeRelayUrl } from './transport/relay-url.js';
import { loadCredentials, clearCredentials, type DeviceCredentials } from './transport/pairing.js';
import {
  detectRelayStateFromLog,
  formatUptime,
  getDetachPaths,
  getDetachedStatus,
  readDetachedLogs,
  stopDetachedAgent,
  type DetachedAgentRecord,
} from './runtime/detach.js';
import {
  loadLocalConfig,
  updateLocalConfig,
  validateDeviceName,
  type LocalConfigState,
  type ManagerPreferences,
} from './runtime/manager-config.js';
import {
  CAPABILITY_GROUPS,
  getCapabilityGroup,
  resolveEffectivePermissions,
} from './runtime/permissions.js';
import { isWindowsAdmin } from './runtime/lab-mode.js';
import {
  describeEffectiveFilesystemScope,
  validateDirectoryPath,
} from './runtime/directories.js';
import {
  disablePdfBrowser,
  enablePdfBrowser,
  getPdfBrowserStatus,
  type PdfBrowserStatus,
} from './runtime/pdf-browser.js';
import {
  checkForUpdates,
  installLatestUpdate,
  type UpdateCheckResult,
  type UpdateInstallResult,
} from './runtime/updater.js';

export interface ManagerIO {
  ask(prompt: string): Promise<string | null>;
  readKey?(prompt: string): Promise<string | null>;
  clear?(): void;
  pause?(message?: string): Promise<void>;
  write(line: string): void;
  close(): void;
}

export interface ManagerDeps {
  version: string;
  cliPath: string;
  brcHome?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  isAdmin?: boolean;
  color?: boolean;
  io?: ManagerIO;
  loadCreds?: () => DeviceCredentials | null;
  clearCreds?: () => boolean;
  getStatus?: () => { running: boolean; staleCleaned: boolean; record?: DetachedAgentRecord; message: string };
  stopAgent?: () => Promise<{ stopped: boolean; forced: boolean; staleCleaned: boolean; pid?: number; message: string }>;
  readLogs?: (lines: number) => { exists: boolean; logFile: string; text: string };
  launchAgent?: (args: string[]) => Promise<{ ok: boolean; code: number; message?: string }>;
  checkUpdates?: (version: string) => Promise<UpdateCheckResult>;
  installUpdate?: (installed: string, target?: string) => Promise<UpdateInstallResult>;
  getPdfStatus?: () => PdfBrowserStatus;
  enablePdf?: () => Promise<{ ok: boolean; status: PdfBrowserStatus; message: string }>;
  disablePdf?: (removeFiles?: boolean) => { ok: boolean; status: PdfBrowserStatus; message: string };
}

export class ManagerAbortError extends Error {
  constructor() {
    super('Cancelled by operator (Ctrl+C).');
    this.name = 'ManagerAbortError';
  }
}

const RULE_WIDTH = 62;

/** Build the CLI arguments that `Start Agent` passes to `cli.js` from saved preferences. */
export function buildManagerLaunchArgs(
  prefs: ManagerPreferences,
  savedCreds: DeviceCredentials | null,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const args: string[] = [];
  const relay = prefs.relayUrl ?? savedCreds?.relayUrl;
  const name = prefs.deviceName ?? savedCreds?.name ?? os.hostname();

  if (relay) args.push('--relay', relay);
  if (name) args.push('--name', name);
  if (prefs.permissionProfile === 'unrestricted') args.push('--unrestricted');
  else if (prefs.permissionProfile === 'lab-networking') args.push('--lab-mode');
  if (!prefs.openBrowser) args.push('--no-browser');
  if (!prefs.enablePlugins) args.push('--no-plugins');
  if ((platform === 'linux' || platform === 'win32' || platform === 'darwin') && prefs.detachByDefault) {
    args.push('--detach');
  }
  return args;
}

// ─── C-Tunnel-inspired UI primitives ─────────────────────────────────────────

const c = (text: string, code: string, color: boolean) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const rule = (color: boolean) => ` ${c('═'.repeat(RULE_WIDTH), '90', color)}`;
const sectionTitle = (title: string, color: boolean) =>
  `\n ${c(title.toUpperCase(), '1;96', color)}\n${rule(color)}\n`;
const kv = (key: string, val: string, color: boolean) =>
  `   ${c(key.padEnd(16), '90', color)} ${val}`;
const opt = (num: string, title: string, desc: string, color: boolean, width = 23) => {
  const n = c(`${num.padStart(2)})`, '1;96', color);
  const t = c(title.padEnd(width), '1;97', color);
  return desc ? ` ${n} ${t}  ${c(desc, '90', color)}` : ` ${n} ${c(title, '1;97', color)}`;
};
const okMsg = (msg: string, color: boolean) => ` ${c('[OK]', '1;92', color)} ${msg}`;
const warnMsg = (msg: string, color: boolean) => ` ${c('[!]', '1;93', color)}  ${msg}`;
const errMsg = (msg: string, color: boolean) => ` ${c('[X]', '1;91', color)}  ${c(msg, '91', color)}`;
const infoMsg = (msg: string, color: boolean) => ` ${c('[*]', '90', color)}  ${msg}`;

function brcLogo(version: string, platform: NodeJS.Platform, color: boolean): string {
  const art = [
    '  ____  ____   ____ ',
    ' | __ )|  _ \\ / ___|',
    ' |  _ \\| |_) | |    ',
    ' | |_) |  _ <| |___ ',
    ' |____/|_| \\_\\\\____|',
  ].join('\n');
  return [
    c(art, '1;96', color),
    ` ${c(`BRC v${version} — Better Remote Commander (${platform})`, '90', color)}`,
    rule(color),
  ].join('\n');
}

function createInteractiveIO(color: boolean): ManagerIO {
  const isTTY = !!process.stdin.isTTY && !!process.stdout.isTTY;

  const askLine = (prompt: string): Promise<string | null> => {
    return new Promise((resolve, reject) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: isTTY,
      });
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        rl.close();
        fn();
      };
      rl.once('SIGINT', () => {
        process.stdout.write('\n');
        done(() => reject(new ManagerAbortError()));
      });
      rl.once('close', () => {
        done(() => resolve(null));
      });
      // rl.question tracks prompt length properly so Backspace never erases the prompt text.
      rl.question(prompt, (answer) => {
        done(() => resolve(answer));
      });
    });
  };

  const readSingleKey = (prompt: string): Promise<string | null> => {
    if (!isTTY || typeof process.stdin.setRawMode !== 'function') {
      return askLine(prompt);
    }
    process.stdout.write(prompt);
    return new Promise((resolve, reject) => {
      const wasRaw = !!process.stdin.isRaw;
      const wasPaused = process.stdin.isPaused();
      let settled = false;

      const cleanup = () => {
        process.stdin.off('data', onData);
        process.stdin.off('end', onEnd);
        process.stdin.off('close', onEnd);
        try { process.stdin.setRawMode(wasRaw); } catch { /* ignore */ }
        if (wasPaused) process.stdin.pause();
      };

      const finish = (val: string | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        process.stdout.write('\n');
        resolve(val);
      };

      const abort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        process.stdout.write('\n');
        reject(new ManagerAbortError());
      };

      const onEnd = () => finish(null);
      const onData = (chunk: Buffer | string) => {
        const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (!s) return;
        if (s === '\x03') { abort(); return; }
        if (s.startsWith('\x1b')) return;
        const ch = s[0];
        if (ch === '\r' || ch === '\n') { finish(''); return; }
        if (/^[\x20-\x7e]$/.test(ch)) finish(ch);
      };

      try { process.stdin.setRawMode(true); } catch { /* ignore */ }
      process.stdin.resume();
      process.stdin.on('data', onData);
      process.stdin.once('end', onEnd);
      process.stdin.once('close', onEnd);
    });
  };

  return {
    ask(prompt: string): Promise<string | null> {
      return askLine(prompt);
    },
    readKey(prompt: string): Promise<string | null> {
      return readSingleKey(prompt);
    },
    clear(): void {
      if (process.stdout.isTTY) {
        process.stdout.write('\x1b[2J\x1b[H');
      }
    },
    async pause(message = c('Press any key to continue...', '90', color)): Promise<void> {
      await readSingleKey(`\n ${message}`);
    },
    write(line: string): void {
      process.stdout.write(line + '\n');
    },
    close(): void {},
  };
}

export function renderManagerDashboard(opts: {
  version: string;
  platform: NodeJS.Platform;
  config: LocalConfigState;
  creds: DeviceCredentials | null;
  running: boolean;
  record?: DetachedAgentRecord;
  relayState: string;
  color?: boolean;
}): string {
  const { version, platform, config, creds, running, record, relayState } = opts;
  const color = opts.color ?? false;
  const prefs = config.preferences;
  const relay = record?.relayUrl ?? prefs.relayUrl ?? creds?.relayUrl ?? '(not configured)';
  const device = record?.name ?? prefs.deviceName ?? creds?.name ?? os.hostname();
  const savedProfile =
    prefs.permissionProfile === 'custom' && prefs.authorizedCapabilities.length
      ? `custom (${prefs.authorizedCapabilities.join(', ')})`
      : prefs.permissionProfile;
  const activeProfile = running
    ? (record?.profile ?? (record?.mode === 'lab' ? 'lab-networking' : 'standard'))
    : savedProfile;
  const detachSupported = platform === 'linux' || platform === 'win32' || platform === 'darwin';
  const execMode = running
    ? 'detached'
    : (detachSupported && prefs.detachByDefault ? 'detached (default)' : 'foreground');

  const stateText = running && record
    ? c(`RUNNING (PID ${record.pid}, uptime ${formatUptime(record.startedAt)})`, '1;92', color)
    : c('STOPPED', '1;93', color);

  const relayText = !running
    ? c('n/a (stopped)', '90', color)
    : relayState === 'connected'
      ? c('connected', '1;92', color)
      : c(relayState, '1;93', color);

  const profileText = activeProfile === 'unrestricted'
    ? c(activeProfile, '1;91', color)
    : activeProfile === 'lab-networking'
      ? c(activeProfile, '1;95', color)
      : c(activeProfile, '1;97', color);

  const lines = [
    brcLogo(version, platform, color),
    '',
    kv('Agent State', stateText, color),
    kv('Relay Status', relayText, color),
    kv('Device Name', c(device, '1;97', color), color),
    kv('Relay Address', c(relay, '37', color), color),
    kv('Active Profile', profileText, color),
    ...(running && activeProfile !== savedProfile
      ? [kv('Saved Profile', c(`${savedProfile} (restart to apply)`, '33', color), color)]
      : []),
    kv('Execution Mode', c(execMode, '37', color), color),
    '',
    rule(color),
    '',
    opt('1', 'Agent Control', 'start, stop, restart, status, logs', color),
    opt('2', 'Connection & Identity', 'relay URL, device name, pairing', color),
    opt('3', 'Features & Modes', '--detach, --lab-mode, --unrestricted, browser, plugins, PDF', color),
    opt('4', 'Permissions & Scopes', 'profiles & local capability groups', color),
    opt('5', 'Permitted Directories', 'allowedDirectories & OS scope', color),
    opt('6', 'Updates & Maintenance', 'check & install @belboy47/brc-agent', color),
    '',
    opt('7', 'Stop Agent & Exit', 'stop detached agent then quit', color),
    opt('0', 'Exit', 'leave running agent active', color),
    '',
    rule(color),
  ];
  return lines.join('\n');
}

export function renderFeaturesSummary(opts: {
  config: LocalConfigState;
  running: boolean;
  record?: DetachedAgentRecord;
  pdfStatus: PdfBrowserStatus;
  color?: boolean;
}): string {
  const { config, running, record, pdfStatus } = opts;
  const color = opts.color ?? false;
  const p = config.preferences;
  const savedLab = p.permissionProfile === 'lab-networking';
  const liveLab = running ? record?.mode === 'lab' : undefined;
  const savedUnrestricted = p.permissionProfile === 'unrestricted';
  const liveUnrestricted = running ? record?.profile === 'unrestricted' : undefined;

  const badge = (on: boolean) => (on ? c('ENABLED', '1;92', color) : c('DISABLED', '90', color));
  const fmt = (savedOn: boolean, liveOn?: boolean): string => {
    const s = badge(savedOn);
    if (!running || liveOn === undefined) return s;
    return savedOn === liveOn
      ? `${s} ${c(`(live: ${liveOn ? 'ON' : 'OFF'})`, '90', color)}`
      : `${s} ${c(`(live: ${liveOn ? 'ON' : 'OFF'} — restart required)`, '33', color)}`;
  };

  const pdfLabel = pdfStatus.enabled
    ? c(pdfStatus.installed ? 'ENABLED (installed)' : 'ENABLED (not installed)', '1;92', color)
    : c(pdfStatus.installed ? 'DISABLED (cached)' : 'DISABLED (not installed)', '90', color);

  return [
    sectionTitle('Features & Modes', color),
    opt('1', 'Detached execution', `[--detach]             ${fmt(p.detachByDefault, running ? true : undefined)}`, color),
    opt('2', 'Laboratory mode', `[--lab-mode]           ${fmt(savedLab, liveLab)}`, color),
    opt('3', 'Unrestricted mode', `[--unrestricted]       ${fmt(savedUnrestricted, liveUnrestricted)}`, color),
    opt('4', 'Browser pairing', `[--no-browser]         ${badge(p.openBrowser)}`, color),
    opt('5', 'Default plugins', `[--no-plugins]         ${badge(p.enablePlugins)}`, color),
    opt('6', 'PDF browser ext', `[--enable-pdf-browser] ${pdfLabel}`, color),
    opt('7', 'Restore defaults', 'reset features & permissions to standard', color),
    '',
    opt('0', 'Back', 'return to main menu (or press Enter)', color),
    '',
    rule(color),
  ].join('\n');
}

export async function runManager(deps: ManagerDeps): Promise<number> {
  const platform = deps.platform ?? process.platform;
  const uid = deps.uid ?? process.getuid?.();
  const color = deps.color ?? terminalColors();
  const paths = getDetachPaths(deps.brcHome);
  const ownedIO = !deps.io;
  const io: ManagerIO = deps.io ?? createInteractiveIO(color);

  const clearScreen = () => io.clear?.();
  const pauseScreen = async (msg?: string) => {
    if (io.pause) await io.pause(msg);
  };
  const readMenuKey = async (labelText: string): Promise<string | null> => {
    const prompt = ` ${c(labelText, '1;97', color)} ${c('(press key)', '90', color)}: `;
    if (io.readKey) return io.readKey(prompt);
    return io.ask(prompt);
  };

  const loadCreds = deps.loadCreds ?? loadCredentials;
  const clearCreds = deps.clearCreds ?? clearCredentials;
  const getStatus = deps.getStatus ?? (() => getDetachedStatus(paths));
  const stopAgent = deps.stopAgent ?? (() => stopDetachedAgent(paths));
  const readLogs = deps.readLogs ?? ((n: number) => readDetachedLogs(n, paths));
  const doCheckUpdates = deps.checkUpdates ?? ((v: string) => checkForUpdates(v, { platform }));
  const doInstallUpdate = deps.installUpdate ?? ((v: string, t?: string) => installLatestUpdate(v, t, { platform }));
  const getPdf = deps.getPdfStatus ?? (() => getPdfBrowserStatus(deps.brcHome));
  const doEnablePdf = deps.enablePdf ?? (() => enablePdfBrowser(deps.brcHome, { platform }));
  const doDisablePdf = deps.disablePdf ?? ((rm?: boolean) => disablePdfBrowser(deps.brcHome, { removeFiles: rm, platform }));

  const launchAgent = deps.launchAgent ?? (async (args: string[]) => {
    const res = spawnSync(process.execPath, [deps.cliPath, ...args], {
      stdio: 'inherit',
      env: { ...process.env, ...(deps.brcHome ? { BRC_HOME: deps.brcHome } : {}) },
    });
    const code = res.status ?? (res.error ? 1 : 0);
    return { ok: code === 0, code, message: res.error?.message };
  });

  const confirm = async (prompt: string): Promise<boolean> => {
    const ans = await io.ask(` ${c(prompt, '1;97', color)} ${c('[y/N]', '90', color)}: `);
    return ans !== null && /^(?:y|yes)$/i.test(ans.trim());
  };

  const handleStart = async (): Promise<boolean> => {
    const cfg = loadLocalConfig(deps.brcHome, platform);
    const creds = loadCreds();
    const st = getStatus();
    if (st.running && st.record) {
      io.write(warnMsg(`Agent is already running (PID ${st.record.pid}).`, color));
      return false;
    }
    const relay = cfg.preferences.relayUrl ?? creds?.relayUrl;
    if (!relay) {
      io.write(warnMsg('No relay address configured yet. Set one in Connection & Identity first.', color));
      return false;
    }
    if (cfg.preferences.permissionProfile === 'lab-networking') {
      if (platform === 'linux' && uid !== 0) {
        io.write(errMsg('lab-networking profile on Linux requires root (run `sudo brc`).', color));
        return false;
      }
      if (platform === 'win32' && !(deps.isAdmin ?? isWindowsAdmin())) {
        io.write(errMsg('lab-networking profile on Windows requires an elevated Administrator terminal.', color));
        return false;
      }
    }
    const args = buildManagerLaunchArgs(cfg.preferences, creds, platform);
    io.write(
      infoMsg(
        args.includes('--detach')
          ? 'Starting agent (will complete any required enrollment, then detach)...'
          : 'Starting agent in foreground mode (Ctrl+C to stop and return)...',
        color,
      ),
    );
    const res = await launchAgent(args);
    if (!res.ok) {
      io.write(errMsg(`Start failed (exit code ${res.code})${res.message ? `: ${res.message}` : ''}.`, color));
      return false;
    }
    return true;
  };

  const handleStop = async (): Promise<void> => {
    const res = await stopAgent();
    io.write(res.stopped ? okMsg(res.message, color) : warnMsg(res.message, color));
  };

  const handleRestart = async (): Promise<void> => {
    const st = getStatus();
    if (st.running) {
      const stopRes = await stopAgent();
      io.write(infoMsg(stopRes.message, color));
      if (!stopRes.stopped && !stopRes.staleCleaned) {
        io.write(errMsg('Aborting restart because the existing instance could not be stopped.', color));
        return;
      }
    }
    await handleStart();
  };

  const offerControlledRestart = async (reason: string): Promise<void> => {
    const st = getStatus();
    if (!st.running) return;
    io.write('\n' + warnMsg(reason, color));
    if (await confirm('Restart the running agent now to apply changes?')) {
      await handleRestart();
    } else {
      io.write(infoMsg('Changes saved. Restart the agent later to apply them.', color));
    }
  };

  const handleAgentControlMenu = async (): Promise<void> => {
    for (;;) {
      clearScreen();
      const st = getStatus();
      const stateVal = st.running && st.record
        ? c(`RUNNING (PID ${st.record.pid}, uptime ${formatUptime(st.record.startedAt)})`, '1;92', color)
        : c('STOPPED', '1;93', color);

      io.write([
        sectionTitle('Agent Control', color),
        kv('Status', stateVal, color),
        '',
        opt('1', 'Start agent', 'launch using saved profile & preferences', color),
        opt('2', 'Stop agent', 'gracefully stop running detached agent', color),
        opt('3', 'Restart agent', 'stop and relaunch with current settings', color),
        opt('4', 'Detailed status', 'PID, profile, relay state, log path', color),
        opt('5', 'View logs', 'last 50 redacted log lines', color),
        '',
        opt('0', 'Back', 'return to main menu', color),
        '',
        rule(color),
      ].join('\n'));

      const choice = await readMenuKey('Enter choice [0-5]');
      if (choice === null || choice.trim() === '' || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const cChoice = choice.trim();

      if (cChoice === '1') {
        await handleStart();
        await pauseScreen();
      } else if (cChoice === '2') {
        await handleStop();
        await pauseScreen();
      } else if (cChoice === '3') {
        await handleRestart();
        await pauseScreen();
      } else if (cChoice === '4') {
        io.write('\n' + getStatus().message);
        await pauseScreen();
      } else if (cChoice === '5') {
        const logs = readLogs(50);
        io.write(`\n ${c(`Logs (${logs.logFile})`, '1;97', color)}\n${rule(color)}\n${logs.text}`);
        await pauseScreen();
      }
    }
  };

  const handleConnectionMenu = async (): Promise<void> => {
    for (;;) {
      clearScreen();
      const cfg = loadLocalConfig(deps.brcHome, platform);
      const creds = loadCreds();
      const currentRelay = cfg.preferences.relayUrl ?? creds?.relayUrl ?? '(not set)';
      const currentName = cfg.preferences.deviceName ?? creds?.name ?? os.hostname();

      io.write([
        sectionTitle('Connection & Identity', color),
        kv('Relay URL', c(currentRelay, '1;97', color), color),
        kv('Device Name', c(currentName, '1;97', color), color),
        kv('Paired', creds ? c('yes', '1;92', color) : c('no', '1;93', color), color),
        '',
        opt('1', 'Configure relay', 'set relay URL and device name', color),
        opt('2', 'Forget pairing', 'clear saved relay URL & credentials', color),
        '',
        opt('0', 'Back', 'return to main menu', color),
        '',
        rule(color),
      ].join('\n'));

      const choice = await readMenuKey('Enter choice [0-2]');
      if (choice === null || choice.trim() === '' || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const cChoice = choice.trim();

      if (cChoice === '1') {
        const baseRelay = cfg.preferences.relayUrl ?? creds?.relayUrl ?? '';
        const rawRelay = await io.ask(` Relay URL [${baseRelay || 'https://relay.example.com'}]: `);
        if (rawRelay === null) continue;
        let nextRelay = baseRelay;
        if (rawRelay.trim()) {
          try {
            nextRelay = normalizeRelayUrl(rawRelay.trim(), true);
          } catch (err) {
            io.write(errMsg(`Invalid relay URL: ${err instanceof Error ? err.message : String(err)}`, color));
            await pauseScreen();
            continue;
          }
        }
        const rawName = await io.ask(` Device name [${currentName}]: `);
        if (rawName === null) continue;
        let nextName = currentName;
        if (rawName.trim()) {
          const v = validateDeviceName(rawName);
          if (!v.valid || !v.value) {
            io.write(errMsg(`Invalid device name: ${v.error}`, color));
            await pauseScreen();
            continue;
          }
          nextName = v.value;
        }
        updateLocalConfig(({ preferences }) => {
          if (nextRelay) preferences.relayUrl = nextRelay;
          preferences.deviceName = nextName;
        }, deps.brcHome, platform);
        io.write(okMsg(`Saved relay "${nextRelay || '(unset)'}" and device name "${nextName}".`, color));
        await offerControlledRestart('Relay/device settings changed.');
        await pauseScreen();
      } else if (cChoice === '2') {
        if (await confirm('Forget saved relay URL and local pairing credentials?')) {
          clearCreds();
          updateLocalConfig(({ preferences }) => {
            delete preferences.relayUrl;
          }, deps.brcHome, platform);
          io.write(okMsg('Cleared saved relay URL and local pairing credentials.', color));
          await pauseScreen();
        }
      }
    }
  };

  const handleDirectoriesMenu = async (): Promise<void> => {
    for (;;) {
      clearScreen();
      const cfg = loadLocalConfig(deps.brcHome, platform);
      const st = getStatus();
      const labActive = st.running ? st.record?.mode === 'lab' : cfg.preferences.permissionProfile === 'lab-networking';

      const scopeLines = describeEffectiveFilesystemScope({
        savedAllowedDirectories: cfg.allowedDirectories,
        labSessionActive: labActive,
        platform,
      }).map((l) => `   ${c(l, '90', color)}`);

      const dirLines = cfg.allowedDirectories.length === 0
        ? [`   ${c('(none — default)', '90', color)}`]
        : cfg.allowedDirectories.map((d, idx) => `   ${c(`${idx + 1})`, '96', color)} ${d}`);

      io.write([
        sectionTitle('Permitted Directories', color),
        ...dirLines,
        '',
        ...scopeLines,
        '',
        opt('1', 'Add directory', 'validate path/symlink & add to allowlist', color),
        opt('2', 'Remove directory', 'remove an entry from allowlist', color),
        opt('3', 'Restore defaults', 'clear saved allowedDirectories', color),
        '',
        opt('0', 'Back', 'return to main menu', color),
        '',
        rule(color),
      ].join('\n'));

      const choice = await readMenuKey('Enter choice [0-3]');
      if (choice === null || choice.trim() === '' || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const cChoice = choice.trim();

      if (cChoice === '1') {
        const input = await io.ask(' Directory path to permit: ');
        if (!input || !input.trim()) continue;
        const v = validateDirectoryPath(input);
        if (!v.valid || !v.normalizedPath) {
          io.write(errMsg(`Validation failed: ${v.error}`, color));
          await pauseScreen();
          continue;
        }
        if (v.isSymlink && v.realPath) {
          io.write(infoMsg(`"${v.normalizedPath}" resolves to "${v.realPath}". Storing real path.`, color));
        }
        const target = v.realPath ?? v.normalizedPath;
        updateLocalConfig(({ allowedDirectories }) => {
          allowedDirectories.push(target);
        }, deps.brcHome, platform);
        io.write(okMsg(`Added permitted directory: ${target}`, color));
        await offerControlledRestart('Directory policy updated.');
        await pauseScreen();
      } else if (cChoice === '2') {
        if (cfg.allowedDirectories.length === 0) {
          io.write(infoMsg('No saved directories to remove.', color));
          await pauseScreen();
          continue;
        }
        const raw = await io.ask(' Enter number or path to remove: ');
        if (!raw || !raw.trim()) continue;
        const idx = Number.parseInt(raw.trim(), 10);
        let removed: string | undefined;
        updateLocalConfig(({ allowedDirectories }) => {
          if (Number.isInteger(idx) && idx >= 1 && idx <= allowedDirectories.length) {
            removed = allowedDirectories.splice(idx - 1, 1)[0];
          } else {
            const pos = allowedDirectories.findIndex((d) => d.toLowerCase() === raw.trim().toLowerCase());
            if (pos >= 0) removed = allowedDirectories.splice(pos, 1)[0];
          }
        }, deps.brcHome, platform);
        if (removed) {
          io.write(okMsg(`Removed permitted directory: ${removed}`, color));
          await offerControlledRestart('Directory policy updated.');
        } else {
          io.write(warnMsg('Directory not found in saved list.', color));
        }
        await pauseScreen();
      } else if (cChoice === '3') {
        if (await confirm('Restore default directory settings (clear saved allowedDirectories)?')) {
          updateLocalConfig(({ allowedDirectories }) => {
            allowedDirectories.length = 0;
          }, deps.brcHome, platform);
          io.write(okMsg('Restored default directory settings.', color));
          await offerControlledRestart('Directory policy restored to defaults.');
          await pauseScreen();
        }
      }
    }
  };

  const handlePermissionsMenu = async (): Promise<void> => {
    for (;;) {
      clearScreen();
      const cfg = loadLocalConfig(deps.brcHome, platform);
      const st = getStatus();
      const prefs = cfg.preferences;
      const effective = resolveEffectivePermissions({
        profile: prefs.permissionProfile,
        authorizedCapabilities: prefs.authorizedCapabilities,
        savedAllowedDirectories: cfg.allowedDirectories,
        labSessionActive: prefs.permissionProfile === 'lab-networking',
      });

      io.write([
        sectionTitle('Permissions & Scoped Capabilities', color),
        kv('Saved Profile', c(prefs.permissionProfile, '1;97', color), color),
        kv('Authorized Caps', effective.authorizedCapabilities.length
          ? c(effective.authorizedCapabilities.join(', '), '1;92', color)
          : c('(none — default blocklist active)', '90', color), color),
        ...(st.running && st.record
          ? [kv('Running Agent', `PID ${st.record.pid}, profile ${st.record.profile ?? st.record.mode}`, color)]
          : []),
        `   ${c('Remote MCP callers cannot modify profiles, capabilities, or blockedCommands.', '90', color)}`,
        '',
        opt('1', 'Standard profile', 'default protections & saved allowlist', color),
        opt('2', 'Lab networking', 'Linux root / Windows Admin firewall & net tools', color),
        opt('3', 'Authorize group', 'grant a scoped local capability group', color),
        opt('4', 'Revoke group', 'remove an authorized capability group', color),
        opt('5', 'Inspect groups', 'list all permitted vs restricted capabilities', color),
        opt('6', 'Restore defaults', 'reset to standard profile', color),
        '',
        opt('0', 'Back', 'return to main menu', color),
        '',
        rule(color),
      ].join('\n'));

      const choice = await readMenuKey('Enter choice [0-6]');
      if (choice === null || choice.trim() === '' || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const cChoice = choice.trim();

      if (cChoice === '1') {
        updateLocalConfig(({ preferences }) => {
          preferences.permissionProfile = 'standard';
          preferences.authorizedCapabilities = [];
        }, deps.brcHome, platform);
        io.write(okMsg('Selected standard permission profile.', color));
        await offerControlledRestart('Permission profile changed to standard.');
        await pauseScreen();
      } else if (cChoice === '2') {
        if (await confirm('Authorize laboratory networking profile (temporary host scope + firewall/networking tools)?')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'lab-networking';
            if (!preferences.authorizedCapabilities.includes('networking-firewall')) {
              preferences.authorizedCapabilities.push('networking-firewall');
            }
          }, deps.brcHome, platform);
          io.write(okMsg('Selected laboratory networking profile.', color));
          await offerControlledRestart('Permission profile changed to lab-networking.');
          await pauseScreen();
        }
      } else if (cChoice === '3') {
        io.write('\n Available scoped capability groups:');
        CAPABILITY_GROUPS.forEach((g, idx) => {
          const active = effective.authorizedCapabilities.includes(g.id)
            ? c(' [AUTHORIZED]', '1;92', color)
            : c(' [restricted]', '90', color);
          io.write(`   ${c(`${idx + 1})`, '96', color)} ${g.id} (${g.riskLevel} risk)${active} - ${g.label}`);
        });
        const pick = await io.ask(' Enter number or capability id to authorize: ');
        if (!pick || !pick.trim()) continue;
        const idx = Number.parseInt(pick.trim(), 10);
        const group = Number.isInteger(idx) && idx >= 1 && idx <= CAPABILITY_GROUPS.length
          ? CAPABILITY_GROUPS[idx - 1]
          : getCapabilityGroup(pick.trim().toLowerCase());
        if (!group) {
          io.write(warnMsg('Unknown capability group.', color));
          await pauseScreen();
          continue;
        }
        io.write(`\n ${c(group.label, '1;97', color)} (${group.id}) — ${group.riskLevel.toUpperCase()} RISK`);
        io.write(` ${c(group.description, '90', color)}`);
        if (await confirm(`Explicitly authorize "${group.id}" locally on this host?`)) {
          updateLocalConfig(({ preferences }) => {
            if (preferences.permissionProfile === 'standard') {
              preferences.permissionProfile = 'custom';
            }
            if (!preferences.authorizedCapabilities.includes(group.id)) {
              preferences.authorizedCapabilities.push(group.id);
            }
          }, deps.brcHome, platform);
          io.write(okMsg(`Authorized capability group: ${group.id}`, color));
          await offerControlledRestart(`Capability "${group.id}" authorized locally.`);
          await pauseScreen();
        }
      } else if (cChoice === '4') {
        if (!prefs.authorizedCapabilities.length) {
          io.write(infoMsg('No extra capabilities are currently authorized.', color));
          await pauseScreen();
          continue;
        }
        prefs.authorizedCapabilities.forEach((id, idx) => io.write(`   ${c(`${idx + 1})`, '96', color)} ${id}`));
        const pick = await io.ask(' Enter number or capability id to revoke: ');
        if (!pick || !pick.trim()) continue;
        const idx = Number.parseInt(pick.trim(), 10);
        const targetId = Number.isInteger(idx) && idx >= 1 && idx <= prefs.authorizedCapabilities.length
          ? prefs.authorizedCapabilities[idx - 1]
          : pick.trim().toLowerCase();
        if (!prefs.authorizedCapabilities.includes(targetId)) {
          io.write(warnMsg('Capability not found in authorized list.', color));
          await pauseScreen();
          continue;
        }
        updateLocalConfig(({ preferences }) => {
          preferences.authorizedCapabilities = preferences.authorizedCapabilities.filter((x) => x !== targetId);
          if (targetId === 'networking-firewall' && preferences.permissionProfile === 'lab-networking') {
            preferences.permissionProfile = preferences.authorizedCapabilities.length ? 'custom' : 'standard';
          } else if (!preferences.authorizedCapabilities.length && preferences.permissionProfile === 'custom') {
            preferences.permissionProfile = 'standard';
          }
        }, deps.brcHome, platform);
        io.write(okMsg(`Revoked capability group: ${targetId}`, color));
        await offerControlledRestart(`Capability "${targetId}" revoked.`);
        await pauseScreen();
      } else if (cChoice === '5') {
        io.write('\n Capability inventory:');
        for (const g of CAPABILITY_GROUPS) {
          const isPermitted = effective.authorizedCapabilities.includes(g.id);
          const status = isPermitted ? c('[PERMITTED] ', '1;92', color) : c('[RESTRICTED]', '90', color);
          io.write(`   ${status} ${c(g.id, '1;97', color)} (${g.riskLevel}): ${g.label}`);
          io.write(`     ${c(g.commands.slice(0, 12).join(', ') + (g.commands.length > 12 ? ', ...' : ''), '90', color)}`);
        }
        await pauseScreen();
      } else if (cChoice === '6') {
        if (await confirm('Restore default permission settings (standard profile, revoke all extra capabilities)?')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = [];
          }, deps.brcHome, platform);
          io.write(okMsg('Restored default permission settings.', color));
          await offerControlledRestart('Permission settings restored to defaults.');
          await pauseScreen();
        }
      }
    }
  };

  const handleFeaturesMenu = async (): Promise<void> => {
    for (;;) {
      clearScreen();
      const cfg = loadLocalConfig(deps.brcHome, platform);
      const st = getStatus();
      const pdf = getPdf();
      io.write(renderFeaturesSummary({
        config: cfg,
        running: st.running,
        record: st.record,
        pdfStatus: pdf,
        color,
      }));

      const choice = await readMenuKey('Enter choice [0-7]');
      if (choice === null || choice.trim() === '' || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const cChoice = choice.trim();

      if (cChoice === '1') {
        const next = !cfg.preferences.detachByDefault;
        updateLocalConfig(({ preferences }) => {
          preferences.detachByDefault = next;
        }, deps.brcHome, platform);
        io.write(okMsg(`Detached execution (--detach) set to ${next ? 'ENABLED' : 'DISABLED'}.`, color));
        await pauseScreen();
      } else if (cChoice === '2') {
        const currentlyLab = cfg.preferences.permissionProfile === 'lab-networking';
        if (currentlyLab) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = preferences.authorizedCapabilities.filter((x) => x !== 'networking-firewall');
          }, deps.brcHome, platform);
          io.write(okMsg('Laboratory mode (--lab-mode) DISABLED.', color));
          await offerControlledRestart('Laboratory mode disabled.');
          await pauseScreen();
        } else {
          if (await confirm('Enable laboratory mode (--lab-mode: temporary host scope + firewall/networking tools; requires Linux root or Windows Admin)?')) {
            updateLocalConfig(({ preferences }) => {
              preferences.permissionProfile = 'lab-networking';
              if (!preferences.authorizedCapabilities.includes('networking-firewall')) {
                preferences.authorizedCapabilities.push('networking-firewall');
              }
            }, deps.brcHome, platform);
            io.write(okMsg('Laboratory mode (--lab-mode) ENABLED.', color));
            await offerControlledRestart('Laboratory mode enabled.');
            await pauseScreen();
          }
        }
      } else if (cChoice === '3') {
        const currentlyUnrestricted = cfg.preferences.permissionProfile === 'unrestricted';
        if (currentlyUnrestricted) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
          }, deps.brcHome, platform);
          io.write(okMsg('Unrestricted mode (--unrestricted) DISABLED (reverted to standard profile).', color));
          await offerControlledRestart('Unrestricted mode disabled.');
          await pauseScreen();
        } else {
          io.write('\n' + warnMsg('WARNING: Unrestricted mode disables BRC command blocklist & directory allowlist.', color));
          io.write(infoMsg('Relay authentication, device enrollment, and OS user/group permissions remain active.', color));
          if (await confirm('Explicitly enable unrestricted mode (--unrestricted) locally on this host?')) {
            updateLocalConfig(({ preferences }) => {
              preferences.permissionProfile = 'unrestricted';
            }, deps.brcHome, platform);
            io.write(okMsg('Unrestricted mode (--unrestricted) ENABLED.', color));
            await offerControlledRestart('Unrestricted mode enabled.');
            await pauseScreen();
          }
        }
      } else if (cChoice === '4') {
        const next = !cfg.preferences.openBrowser;
        updateLocalConfig(({ preferences }) => {
          preferences.openBrowser = next;
        }, deps.brcHome, platform);
        io.write(okMsg(`Browser pairing set to ${next ? 'ENABLED' : 'DISABLED (--no-browser)'}.`, color));
        await pauseScreen();
      } else if (cChoice === '5') {
        const next = !cfg.preferences.enablePlugins;
        updateLocalConfig(({ preferences }) => {
          preferences.enablePlugins = next;
        }, deps.brcHome, platform);
        io.write(okMsg(`Default plugins set to ${next ? 'ENABLED' : 'DISABLED (--no-plugins)'}.`, color));
        await offerControlledRestart('Plugin preference updated.');
        await pauseScreen();
      } else if (cChoice === '6') {
        if (pdf.enabled) {
          const remove = await confirm('Disable PDF browser extension. Also remove cached files from disk?');
          const res = doDisablePdf(remove);
          io.write(okMsg(res.message, color));
          await pauseScreen();
        } else {
          if (await confirm('Install and enable the optional PDF browser extension (md-to-pdf / Chromium)?')) {
            io.write(infoMsg('Installing PDF browser extension...', color));
            const res = await doEnablePdf();
            io.write(res.ok ? okMsg(res.message, color) : errMsg(res.message, color));
            await pauseScreen();
          }
        }
      } else if (cChoice === '7') {
        if (await confirm('Restore all feature & permission defaults (standard profile, detached ON, plugins OFF, PDF browser OFF)?')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = [];
            preferences.detachByDefault = platform === 'linux' || platform === 'win32' || platform === 'darwin';
            preferences.openBrowser = platform !== 'linux';
            preferences.enablePlugins = false;
            preferences.pdfBrowserEnabled = false;
          }, deps.brcHome, platform);
          io.write(okMsg('Restored all feature and permission defaults.', color));
          await offerControlledRestart('Feature defaults restored.');
          await pauseScreen();
        }
      }
    }
  };

  const handleUpdatesMenu = async (): Promise<void> => {
    for (;;) {
      clearScreen();
      io.write([
        sectionTitle('Updates & Maintenance', color),
        kv('Installed', c(`v${deps.version}`, '1;97', color), color),
        kv('Package', c('@belboy47/brc-agent', '37', color), color),
        '',
        opt('1', 'Check & update', 'check npm registry and install latest release', color),
        '',
        opt('0', 'Back', 'return to main menu', color),
        '',
        rule(color),
      ].join('\n'));

      const choice = await readMenuKey('Enter choice [0-1]');
      if (choice === null || choice.trim() === '' || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      if (choice.trim() !== '1') continue;

      io.write('\n' + infoMsg('Checking npm registry for @belboy47/brc-agent updates...', color));
      const check = await doCheckUpdates(deps.version);
      if (!check.ok) {
        io.write(errMsg(`Update check failed: ${check.error}`, color));
        io.write(infoMsg('Manual update command: npm update -g @belboy47/brc-agent', color));
        await pauseScreen();
        continue;
      }
      io.write(kv('Installed', check.installedVersion, color));
      io.write(kv('Latest', String(check.latestVersion), color));
      if (!check.updateAvailable) {
        io.write(okMsg('You are already running the latest version.', color));
        await pauseScreen();
        continue;
      }

      const st = getStatus();
      if (st.running && st.record) {
        io.write(warnMsg(`A detached agent (PID ${st.record.pid}) is running and will be stopped before updating.`, color));
        io.write(infoMsg('The agent will NOT be restarted automatically after the update.', color));
      }
      if (!(await confirm(`Install @belboy47/brc-agent@${check.latestVersion} now?`))) {
        io.write(infoMsg('Update cancelled.', color));
        await pauseScreen();
        continue;
      }

      if (st.running) {
        const stopRes = await stopAgent();
        io.write(infoMsg(stopRes.message, color));
        if (!stopRes.stopped && !stopRes.staleCleaned) {
          io.write(errMsg('Update aborted because the running agent could not be stopped cleanly.', color));
          await pauseScreen();
          continue;
        }
      }

      io.write(infoMsg(`Installing @belboy47/brc-agent@${check.latestVersion}...`, color));
      const res = await doInstallUpdate(check.installedVersion, check.latestVersion);
      if (!res.ok) {
        io.write(errMsg(`Update failed: ${res.error}`, color));
        io.write(infoMsg(`Recovery command: ${res.recoveryCommand}`, color));
      } else {
        io.write(okMsg(`Updated to @belboy47/brc-agent@${check.latestVersion}.`, color));
        io.write(infoMsg('Exit and relaunch `brc` to use the new version.', color));
      }
      await pauseScreen();
    }
  };

  try {
    for (;;) {
      clearScreen();
      const config = loadLocalConfig(deps.brcHome, platform);
      if (config.recoveredFromInvalid) {
        io.write(warnMsg(config.recoveredFromInvalid, color));
      }
      const creds = loadCreds();
      const status = getStatus();
      const relayState = status.running ? (status.record?.relayState ?? detectRelayStateFromLog(paths)) : 'n/a';

      io.write(renderManagerDashboard({
        version: deps.version,
        platform,
        config,
        creds,
        running: status.running,
        record: status.record,
        relayState,
        color,
      }));

      const raw = await readMenuKey('Enter choice [0-7]');
      if (raw === null) return 0;
      const choice = raw.trim();

      if (choice === '1') {
        await handleAgentControlMenu();
      } else if (choice === '2') {
        await handleConnectionMenu();
      } else if (choice === '3') {
        await handleFeaturesMenu();
      } else if (choice === '4') {
        await handlePermissionsMenu();
      } else if (choice === '5') {
        await handleDirectoriesMenu();
      } else if (choice === '6') {
        await handleUpdatesMenu();
      } else if (choice === '7') {
        const st = getStatus();
        if (st.running) {
          const stopRes = await stopAgent();
          io.write(okMsg(stopRes.message, color));
        }
        io.write(infoMsg('Exiting BRC manager.', color));
        return 0;
      } else if (choice === '0' || choice.toLowerCase() === 'q' || choice.toLowerCase() === 'exit') {
        const st = getStatus();
        if (st.running && st.record) {
          io.write(okMsg(`Exiting BRC manager. Detached agent (PID ${st.record.pid}) remains running.`, color));
        } else {
          io.write(infoMsg('Exiting BRC manager.', color));
        }
        return 0;
      }
    }
  } catch (err) {
    if (err instanceof ManagerAbortError) {
      io.write(infoMsg('Cancelled (Ctrl+C). Any unfinalized changes were discarded.', color));
      return 130;
    }
    throw err;
  } finally {
    if (ownedIO) io.close();
  }
}
