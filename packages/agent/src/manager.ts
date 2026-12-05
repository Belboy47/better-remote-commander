/**
 * Interactive terminal manager for Better Remote Commander (`brc`).
 *
 * Features:
 * - Clean hierarchical menus (single-digit keys 0-9, no Enter needed in a TTY).
 * - Screen-clearing transitions between views with pause-on-output.
 * - ANSI colorized status badges and key highlights (respecting NO_COLOR / BRC_COLOR=0).
 * - Cross-platform (Linux, Windows, macOS) backed by the exact same runtime modules as the CLI.
 */
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createTerminalPrompts } from './terminal-setup.js';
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
  if (prefs.permissionProfile === 'lab-networking') args.push('--lab-mode');
  if (!prefs.openBrowser) args.push('--no-browser');
  if (!prefs.enablePlugins) args.push('--no-plugins');
  if ((platform === 'linux' || platform === 'win32' || platform === 'darwin') && prefs.detachByDefault) {
    args.push('--detach');
  }
  return args;
}

function ansi(text: string, code: string, color: boolean): string {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function keyBadge(k: string, color: boolean): string {
  return ansi(`[${k}]`, '1;96', color);
}

function createInteractiveIO(color: boolean): ManagerIO {
  const isTTY = !!process.stdin.isTTY && !!process.stdout.isTTY;

  const readSingleKey = (prompt: string): Promise<string | null> => {
    process.stdout.write(prompt);
    if (!isTTY || typeof process.stdin.setRawMode !== 'function') {
      const p = createTerminalPrompts(process.stdin, process.stdout);
      return p.ask('').finally(() => p.close());
    }
    return new Promise((resolve) => {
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

      const onEnd = () => finish(null);
      const onData = (chunk: Buffer | string) => {
        const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (!s) return;
        if (s === '\x03') { finish('0'); return; } // Ctrl+C
        // Ignore ANSI arrow/function escape sequences; accept single printable char or Enter.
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
    async ask(prompt: string): Promise<string | null> {
      const p = createTerminalPrompts(process.stdin, process.stdout);
      try {
        return await p.ask(prompt);
      } finally {
        p.close();
      }
    },
    readKey(prompt: string): Promise<string | null> {
      return readSingleKey(prompt);
    },
    clear(): void {
      if (process.stdout.isTTY) {
        process.stdout.write('\x1b[2J\x1b[H');
      }
    },
    async pause(message = ansi('Press any key to continue...', '2', color)): Promise<void> {
      await readSingleKey(`\n${message}`);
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

  const statePlain = running && record
    ? `RUNNING (PID ${record.pid}, uptime ${formatUptime(record.startedAt)})`
    : 'STOPPED';
  const stateColored = running
    ? ansi(statePlain, '1;92', color)
    : ansi(statePlain, '1;93', color);

  const relayConnPlain = running ? relayState : 'n/a (stopped)';
  const relayConnColored = !running
    ? ansi(relayConnPlain, '2', color)
    : relayState === 'connected'
      ? ansi(relayConnPlain, '1;92', color)
      : ansi(relayConnPlain, '1;93', color);

  const profileColored = activeProfile === 'lab-networking'
    ? ansi(activeProfile, '1;95', color)
    : ansi(activeProfile, '1;94', color);

  const width = 76;
  const rule = '-'.repeat(width - 2);
  const border = (s: string) => ansi(s, '2;34', color);
  const label = (s: string) => ansi(s, '2', color);
  const row = (rawLeft: string, styledLeft = rawLeft) => {
    const pad = Math.max(0, width - 4 - rawLeft.length);
    return border('| ') + styledLeft + ' '.repeat(pad) + border(' |');
  };

  const title = ` BRC v${version} (${platform})  |  Better Remote Commander`;
  const lines = [
    border('+' + rule + '+'),
    row(title, ansi(title, '1;96', color)),
    border('+' + rule + '+'),
    row(` Agent State     : ${statePlain}`, ` ${label('Agent State     :')} ${stateColored}`),
    row(` Relay Status    : ${relayConnPlain}`, ` ${label('Relay Status    :')} ${relayConnColored}`),
    row(` Device Name     : ${device}`, ` ${label('Device Name     :')} ${ansi(device, '1', color)}`),
    row(` Relay Address   : ${relay}`, ` ${label('Relay Address   :')} ${relay}`),
    row(` Active Profile  : ${activeProfile}`, ` ${label('Active Profile  :')} ${profileColored}`),
    ...(running && activeProfile !== savedProfile
      ? [row(` Saved Profile   : ${savedProfile} (restart to apply)`, ` ${label('Saved Profile   :')} ${ansi(savedProfile + ' (restart to apply)', '33', color)}`)]
      : []),
    row(` Execution Mode  : ${execMode}`, ` ${label('Execution Mode  :')} ${execMode}`),
    border('+' + rule + '+'),
    '',
    `  ${ansi('MAIN MENU', '1;97', color)} ${ansi('(press key — no Enter required)', '2', color)}`,
    '',
    `  ${keyBadge('1', color)} Agent Control          ${ansi('start, stop, restart, status, logs', '2', color)}`,
    `  ${keyBadge('2', color)} Connection & Identity  ${ansi('relay URL, device name, pairing', '2', color)}`,
    `  ${keyBadge('3', color)} Features & Modes       ${ansi('--detach, --lab-mode, browser, plugins, PDF', '2', color)}`,
    `  ${keyBadge('4', color)} Permissions & Scopes   ${ansi('profiles & local capability groups', '2', color)}`,
    `  ${keyBadge('5', color)} Permitted Directories  ${ansi('allowedDirectories & OS scope', '2', color)}`,
    `  ${keyBadge('6', color)} Updates & Maintenance  ${ansi('check & install @belboy47/brc-agent', '2', color)}`,
    '',
    `  ${keyBadge('7', color)} Stop Agent & Exit`,
    `  ${keyBadge('0', color)} Exit Manager ${ansi('(leave running agent active)', '2', color)}`,
    '',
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

  const badge = (on: boolean) => (on ? ansi('ENABLED ', '1;92', color) : ansi('DISABLED', '2;33', color));
  const fmt = (savedOn: boolean, liveOn?: boolean): string => {
    const s = badge(savedOn);
    if (!running || liveOn === undefined) return s;
    return savedOn === liveOn
      ? `${s} ${ansi(`(live: ${liveOn ? 'ON' : 'OFF'})`, '2', color)}`
      : `${s} ${ansi(`(live: ${liveOn ? 'ON' : 'OFF'} — restart required)`, '33', color)}`;
  };

  const pdfLabel = pdfStatus.enabled
    ? ansi(pdfStatus.installed ? 'ENABLED (installed)' : 'ENABLED (not installed)', '1;92', color)
    : ansi(pdfStatus.installed ? 'DISABLED (cached on disk)' : 'DISABLED (not installed)', '2;33', color);

  return [
    ansi('  FEATURES & MODES', '1;96', color),
    ansi('  Toggle CLI-equivalent flags and optional extensions', '2', color),
    '',
    `  ${keyBadge('1', color)} Detached execution   ${ansi('[--detach]', '2', color)}             : ${fmt(p.detachByDefault, running ? true : undefined)}`,
    `  ${keyBadge('2', color)} Laboratory mode      ${ansi('[--lab-mode]', '2', color)}           : ${fmt(savedLab, liveLab)}`,
    `  ${keyBadge('3', color)} Open browser pairing ${ansi('[--no-browser]', '2', color)}         : ${badge(p.openBrowser)}`,
    `  ${keyBadge('4', color)} Default plugins      ${ansi('[--no-plugins]', '2', color)}         : ${badge(p.enablePlugins)}`,
    `  ${keyBadge('5', color)} PDF browser ext      ${ansi('[--enable-pdf-browser]', '2', color)} : ${pdfLabel}`,
    `  ${keyBadge('6', color)} Restore all feature & permission defaults`,
    `  ${keyBadge('0', color)} Back to Main Menu`,
    '',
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
  const readMenuKey = async (prompt: string): Promise<string | null> => {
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
    const ans = await io.ask(prompt);
    return ans !== null && /^(?:y|yes)$/i.test(ans.trim());
  };

  const handleStart = async (): Promise<boolean> => {
    const cfg = loadLocalConfig(deps.brcHome, platform);
    const creds = loadCreds();
    const st = getStatus();
    if (st.running && st.record) {
      io.write(ansi(`Agent is already running (PID ${st.record.pid}).`, '33', color));
      return false;
    }
    const relay = cfg.preferences.relayUrl ?? creds?.relayUrl;
    if (!relay) {
      io.write(ansi('No relay address configured yet. Configure one in Connection & Identity first.', '33', color));
      return false;
    }
    if (cfg.preferences.permissionProfile === 'lab-networking') {
      if (platform === 'linux' && uid !== 0) {
        io.write(ansi('Error: lab-networking profile on Linux requires root (run `sudo brc`).', '31', color));
        return false;
      }
      if (platform === 'win32' && !(deps.isAdmin ?? isWindowsAdmin())) {
        io.write(ansi('Error: lab-networking profile on Windows requires an elevated Administrator terminal.', '31', color));
        return false;
      }
    }
    const args = buildManagerLaunchArgs(cfg.preferences, creds, platform);
    io.write(
      args.includes('--detach')
        ? ansi('Starting agent (will complete any required enrollment, then detach)...', '36', color)
        : ansi('Starting agent in foreground mode (Ctrl+C to stop and return)...', '36', color),
    );
    const res = await launchAgent(args);
    if (!res.ok) {
      io.write(ansi(`Start failed (exit code ${res.code})${res.message ? `: ${res.message}` : ''}.`, '31', color));
      return false;
    }
    return true;
  };

  const handleStop = async (): Promise<void> => {
    const res = await stopAgent();
    io.write(res.stopped ? ansi(res.message, '32', color) : ansi(res.message, '33', color));
  };

  const handleRestart = async (): Promise<void> => {
    const st = getStatus();
    if (st.running) {
      const stopRes = await stopAgent();
      io.write(stopRes.message);
      if (!stopRes.stopped && !stopRes.staleCleaned) {
        io.write(ansi('Aborting restart because the existing instance could not be stopped.', '31', color));
        return;
      }
    }
    await handleStart();
  };

  const offerControlledRestart = async (reason: string): Promise<void> => {
    const st = getStatus();
    if (!st.running) return;
    io.write(ansi(`\nNote: ${reason}`, '33', color));
    if (await confirm('Restart the running agent now to apply changes? [y/N]: ')) {
      await handleRestart();
    } else {
      io.write('Changes saved. Restart the agent later to apply them.');
    }
  };

  const handleAgentControlMenu = async (): Promise<void> => {
    for (;;) {
      clearScreen();
      const st = getStatus();
      const stateBadge = st.running && st.record
        ? ansi(`RUNNING (PID ${st.record.pid}, uptime ${formatUptime(st.record.startedAt)})`, '1;92', color)
        : ansi('STOPPED', '1;93', color);

      io.write([
        ansi('  AGENT CONTROL', '1;96', color),
        `  Current state: ${stateBadge}`,
        '',
        `  ${keyBadge('1', color)} Start agent`,
        `  ${keyBadge('2', color)} Stop agent`,
        `  ${keyBadge('3', color)} Restart agent`,
        `  ${keyBadge('4', color)} Detailed agent status`,
        `  ${keyBadge('5', color)} View agent logs (last 50 lines)`,
        `  ${keyBadge('0', color)} Back to Main Menu`,
        '',
      ].join('\n'));

      const choice = await readMenuKey('Select [0-5]: ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const c = choice.trim();

      if (c === '1') {
        await handleStart();
        await pauseScreen();
      } else if (c === '2') {
        await handleStop();
        await pauseScreen();
      } else if (c === '3') {
        await handleRestart();
        await pauseScreen();
      } else if (c === '4') {
        io.write('\n' + getStatus().message);
        await pauseScreen();
      } else if (c === '5') {
        const logs = readLogs(50);
        io.write(`\n--- Agent Logs (${logs.logFile}) ---\n${logs.text}`);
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
        ansi('  CONNECTION & IDENTITY', '1;96', color),
        `  Relay URL   : ${currentRelay}`,
        `  Device Name : ${currentName}`,
        `  Paired      : ${creds ? ansi('yes', '32', color) : ansi('no', '33', color)}`,
        '',
        `  ${keyBadge('1', color)} Configure relay URL & device name`,
        `  ${keyBadge('2', color)} Forget saved relay & pairing credentials`,
        `  ${keyBadge('0', color)} Back to Main Menu`,
        '',
      ].join('\n'));

      const choice = await readMenuKey('Select [0-2]: ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const c = choice.trim();

      if (c === '1') {
        const baseRelay = cfg.preferences.relayUrl ?? creds?.relayUrl ?? '';
        const rawRelay = await io.ask(`Relay URL [${baseRelay || 'https://relay.example.com'}]: `);
        if (rawRelay === null) continue;
        let nextRelay = baseRelay;
        if (rawRelay.trim()) {
          try {
            nextRelay = normalizeRelayUrl(rawRelay.trim(), true);
          } catch (err) {
            io.write(ansi(`Invalid relay URL: ${err instanceof Error ? err.message : String(err)}`, '31', color));
            await pauseScreen();
            continue;
          }
        }
        const rawName = await io.ask(`Device name [${currentName}]: `);
        if (rawName === null) continue;
        let nextName = currentName;
        if (rawName.trim()) {
          const v = validateDeviceName(rawName);
          if (!v.valid || !v.value) {
            io.write(ansi(`Invalid device name: ${v.error}`, '31', color));
            await pauseScreen();
            continue;
          }
          nextName = v.value;
        }
        updateLocalConfig(({ preferences }) => {
          if (nextRelay) preferences.relayUrl = nextRelay;
          preferences.deviceName = nextName;
        }, deps.brcHome, platform);
        io.write(ansi(`Saved relay "${nextRelay || '(unset)'}" and device name "${nextName}".`, '32', color));
        await offerControlledRestart('Relay/device settings changed.');
        await pauseScreen();
      } else if (c === '2') {
        if (await confirm('Forget saved relay URL and local pairing credentials? [y/N]: ')) {
          clearCreds();
          updateLocalConfig(({ preferences }) => {
            delete preferences.relayUrl;
          }, deps.brcHome, platform);
          io.write(ansi('Cleared saved relay URL and local pairing credentials.', '32', color));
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

      io.write(ansi('  PERMITTED DIRECTORIES', '1;96', color));
      if (cfg.allowedDirectories.length === 0) {
        io.write('  Saved allowedDirectories: (none — default)');
      } else {
        cfg.allowedDirectories.forEach((d, idx) => io.write(`  ${idx + 1}) ${d}`));
      }
      for (const line of describeEffectiveFilesystemScope({
        savedAllowedDirectories: cfg.allowedDirectories,
        labSessionActive: labActive,
        platform,
      })) {
        io.write(ansi(`  ${line}`, '2', color));
      }
      io.write('');
      io.write(`  ${keyBadge('1', color)} Add directory`);
      io.write(`  ${keyBadge('2', color)} Remove directory`);
      io.write(`  ${keyBadge('3', color)} Restore default directory settings`);
      io.write(`  ${keyBadge('0', color)} Back to Main Menu`);
      io.write('');

      const choice = await readMenuKey('Select [0-3]: ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const c = choice.trim();

      if (c === '1') {
        const input = await io.ask('Directory path to permit: ');
        if (!input || !input.trim()) continue;
        const v = validateDirectoryPath(input);
        if (!v.valid || !v.normalizedPath) {
          io.write(ansi(`Validation failed: ${v.error}`, '31', color));
          await pauseScreen();
          continue;
        }
        if (v.isSymlink && v.realPath) {
          io.write(`Note: "${v.normalizedPath}" resolves to "${v.realPath}". Storing normalized real path.`);
        }
        const target = v.realPath ?? v.normalizedPath;
        updateLocalConfig(({ allowedDirectories }) => {
          allowedDirectories.push(target);
        }, deps.brcHome, platform);
        io.write(ansi(`Added permitted directory: ${target}`, '32', color));
        await offerControlledRestart('Directory policy updated.');
        await pauseScreen();
      } else if (c === '2') {
        if (cfg.allowedDirectories.length === 0) {
          io.write('No saved directories to remove.');
          await pauseScreen();
          continue;
        }
        const raw = await io.ask('Enter number or path to remove: ');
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
          io.write(ansi(`Removed permitted directory: ${removed}`, '32', color));
          await offerControlledRestart('Directory policy updated.');
        } else {
          io.write(ansi('Directory not found in saved list.', '33', color));
        }
        await pauseScreen();
      } else if (c === '3') {
        if (await confirm('Restore default directory settings (clear saved allowedDirectories)? [y/N]: ')) {
          updateLocalConfig(({ allowedDirectories }) => {
            allowedDirectories.length = 0;
          }, deps.brcHome, platform);
          io.write(ansi('Restored default directory settings.', '32', color));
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
        ansi('  PERMISSIONS & SCOPED CAPABILITIES', '1;96', color),
        `  Saved profile   : ${ansi(prefs.permissionProfile, '1', color)}`,
        `  Authorized caps : ${effective.authorizedCapabilities.length ? ansi(effective.authorizedCapabilities.join(', '), '32', color) : ansi('(none — default blocklist active)', '2', color)}`,
        ...(st.running && st.record
          ? [`  Running agent   : PID ${st.record.pid}, profile ${st.record.profile ?? st.record.mode}`]
          : []),
        ansi('  Remote MCP callers cannot modify profiles, capabilities, or blockedCommands.', '2', color),
        '',
        `  ${keyBadge('1', color)} Select standard profile (default protections)`,
        `  ${keyBadge('2', color)} Select laboratory networking profile (Linux root / Windows Admin)`,
        `  ${keyBadge('3', color)} Authorize a scoped capability group`,
        `  ${keyBadge('4', color)} Revoke an authorized capability group`,
        `  ${keyBadge('5', color)} Inspect all capability groups (permitted vs restricted)`,
        `  ${keyBadge('6', color)} Restore default permission settings`,
        `  ${keyBadge('0', color)} Back to Main Menu`,
        '',
      ].join('\n'));

      const choice = await readMenuKey('Select [0-6]: ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const c = choice.trim();

      if (c === '1') {
        updateLocalConfig(({ preferences }) => {
          preferences.permissionProfile = 'standard';
          preferences.authorizedCapabilities = [];
        }, deps.brcHome, platform);
        io.write(ansi('Selected standard permission profile.', '32', color));
        await offerControlledRestart('Permission profile changed to standard.');
        await pauseScreen();
      } else if (c === '2') {
        if (await confirm('Authorize laboratory networking profile (temporary host scope + firewall/networking tools)? [y/N]: ')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'lab-networking';
            if (!preferences.authorizedCapabilities.includes('networking-firewall')) {
              preferences.authorizedCapabilities.push('networking-firewall');
            }
          }, deps.brcHome, platform);
          io.write(ansi('Selected laboratory networking profile.', '32', color));
          await offerControlledRestart('Permission profile changed to lab-networking.');
          await pauseScreen();
        }
      } else if (c === '3') {
        io.write('\nAvailable scoped capability groups:');
        CAPABILITY_GROUPS.forEach((g, idx) => {
          const active = effective.authorizedCapabilities.includes(g.id)
            ? ansi(' [AUTHORIZED]', '32', color)
            : ansi(' [restricted]', '2', color);
          io.write(`  ${idx + 1}) ${g.id} (${g.riskLevel} risk)${active} - ${g.label}`);
        });
        const pick = await io.ask('Enter number or capability id to authorize: ');
        if (!pick || !pick.trim()) continue;
        const idx = Number.parseInt(pick.trim(), 10);
        const group = Number.isInteger(idx) && idx >= 1 && idx <= CAPABILITY_GROUPS.length
          ? CAPABILITY_GROUPS[idx - 1]
          : getCapabilityGroup(pick.trim().toLowerCase());
        if (!group) {
          io.write(ansi('Unknown capability group.', '33', color));
          await pauseScreen();
          continue;
        }
        io.write(`\nCapability: ${group.label} (${group.id})`);
        io.write(`Risk level: ${group.riskLevel.toUpperCase()}`);
        io.write(`Details:    ${group.description}`);
        if (await confirm(`Explicitly authorize "${group.id}" locally on this host? [y/N]: `)) {
          updateLocalConfig(({ preferences }) => {
            if (preferences.permissionProfile === 'standard') {
              preferences.permissionProfile = 'custom';
            }
            if (!preferences.authorizedCapabilities.includes(group.id)) {
              preferences.authorizedCapabilities.push(group.id);
            }
          }, deps.brcHome, platform);
          io.write(ansi(`Authorized capability group: ${group.id}`, '32', color));
          await offerControlledRestart(`Capability "${group.id}" authorized locally.`);
          await pauseScreen();
        }
      } else if (c === '4') {
        if (!prefs.authorizedCapabilities.length) {
          io.write('No extra capabilities are currently authorized.');
          await pauseScreen();
          continue;
        }
        prefs.authorizedCapabilities.forEach((id, idx) => io.write(`  ${idx + 1}) ${id}`));
        const pick = await io.ask('Enter number or capability id to revoke: ');
        if (!pick || !pick.trim()) continue;
        const idx = Number.parseInt(pick.trim(), 10);
        const targetId = Number.isInteger(idx) && idx >= 1 && idx <= prefs.authorizedCapabilities.length
          ? prefs.authorizedCapabilities[idx - 1]
          : pick.trim().toLowerCase();
        if (!prefs.authorizedCapabilities.includes(targetId)) {
          io.write(ansi('Capability not found in authorized list.', '33', color));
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
        io.write(ansi(`Revoked capability group: ${targetId}`, '32', color));
        await offerControlledRestart(`Capability "${targetId}" revoked.`);
        await pauseScreen();
      } else if (c === '5') {
        io.write('\nCapability inventory:');
        for (const g of CAPABILITY_GROUPS) {
          const isPermitted = effective.authorizedCapabilities.includes(g.id);
          const status = isPermitted ? ansi('[PERMITTED]', '32', color) : ansi('[RESTRICTED]', '2', color);
          io.write(`  ${status} ${g.id} (${g.riskLevel}): ${g.label}`);
          io.write(`    Commands: ${g.commands.slice(0, 12).join(', ')}${g.commands.length > 12 ? ', ...' : ''}`);
        }
        await pauseScreen();
      } else if (c === '6') {
        if (await confirm('Restore default permission settings (standard profile, revoke all extra capabilities)? [y/N]: ')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = [];
          }, deps.brcHome, platform);
          io.write(ansi('Restored default permission settings.', '32', color));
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

      const choice = await readMenuKey('Select [0-6]: ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const c = choice.trim();

      if (c === '1') {
        const next = !cfg.preferences.detachByDefault;
        updateLocalConfig(({ preferences }) => {
          preferences.detachByDefault = next;
        }, deps.brcHome, platform);
        io.write(ansi(`Detached execution (--detach) set to ${next ? 'ENABLED' : 'DISABLED'}.`, '32', color));
        await pauseScreen();
      } else if (c === '2') {
        const currentlyLab = cfg.preferences.permissionProfile === 'lab-networking';
        if (currentlyLab) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = preferences.authorizedCapabilities.filter((x) => x !== 'networking-firewall');
          }, deps.brcHome, platform);
          io.write(ansi('Laboratory mode (--lab-mode) DISABLED.', '32', color));
          await offerControlledRestart('Laboratory mode disabled.');
          await pauseScreen();
        } else {
          if (await confirm('Enable laboratory mode (--lab-mode: temporary host scope + firewall/networking tools; requires Linux root or Windows Admin)? [y/N]: ')) {
            updateLocalConfig(({ preferences }) => {
              preferences.permissionProfile = 'lab-networking';
              if (!preferences.authorizedCapabilities.includes('networking-firewall')) {
                preferences.authorizedCapabilities.push('networking-firewall');
              }
            }, deps.brcHome, platform);
            io.write(ansi('Laboratory mode (--lab-mode) ENABLED.', '32', color));
            await offerControlledRestart('Laboratory mode enabled.');
            await pauseScreen();
          }
        }
      } else if (c === '3') {
        const next = !cfg.preferences.openBrowser;
        updateLocalConfig(({ preferences }) => {
          preferences.openBrowser = next;
        }, deps.brcHome, platform);
        io.write(ansi(`Open browser on pairing set to ${next ? 'ENABLED' : 'DISABLED (--no-browser)'}.`, '32', color));
        await pauseScreen();
      } else if (c === '4') {
        const next = !cfg.preferences.enablePlugins;
        updateLocalConfig(({ preferences }) => {
          preferences.enablePlugins = next;
        }, deps.brcHome, platform);
        io.write(ansi(`Default plugins set to ${next ? 'ENABLED' : 'DISABLED (--no-plugins)'}.`, '32', color));
        await offerControlledRestart('Plugin preference updated.');
        await pauseScreen();
      } else if (c === '5') {
        if (pdf.enabled) {
          const remove = await confirm('Disable PDF browser extension. Also remove cached files from disk? [y/N]: ');
          const res = doDisablePdf(remove);
          io.write(ansi(res.message, '32', color));
          await pauseScreen();
        } else {
          if (await confirm('Install and enable the optional PDF browser extension (md-to-pdf / Chromium)? [y/N]: ')) {
            io.write('Installing PDF browser extension...');
            const res = await doEnablePdf();
            io.write(res.ok ? ansi(res.message, '32', color) : ansi(res.message, '31', color));
            await pauseScreen();
          }
        }
      } else if (c === '6') {
        if (await confirm('Restore all feature & permission defaults (standard profile, detached ON, plugins OFF, PDF browser OFF)? [y/N]: ')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = [];
            preferences.detachByDefault = platform === 'linux' || platform === 'win32' || platform === 'darwin';
            preferences.openBrowser = platform !== 'linux';
            preferences.enablePlugins = false;
            preferences.pdfBrowserEnabled = false;
          }, deps.brcHome, platform);
          io.write(ansi('Restored all feature and permission defaults.', '32', color));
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
        ansi('  UPDATES & MAINTENANCE', '1;96', color),
        `  Installed version : ${deps.version}`,
        `  Package           : @belboy47/brc-agent`,
        '',
        `  ${keyBadge('1', color)} Check for & install BRC updates`,
        `  ${keyBadge('0', color)} Back to Main Menu`,
        '',
      ].join('\n'));

      const choice = await readMenuKey('Select [0-1]: ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      if (choice.trim() !== '1') continue;

      io.write('\nChecking npm registry for @belboy47/brc-agent updates...');
      const check = await doCheckUpdates(deps.version);
      if (!check.ok) {
        io.write(ansi(`Update check failed: ${check.error}`, '31', color));
        io.write('Manual update command: npm update -g @belboy47/brc-agent');
        await pauseScreen();
        continue;
      }
      io.write(`Installed version: ${check.installedVersion}`);
      io.write(`Latest version:    ${check.latestVersion}`);
      if (!check.updateAvailable) {
        io.write(ansi('You are already running the latest version.', '32', color));
        await pauseScreen();
        continue;
      }

      const st = getStatus();
      if (st.running && st.record) {
        io.write(ansi(`Note: A detached agent (PID ${st.record.pid}) is running and will be stopped before updating.`, '33', color));
        io.write('The agent will NOT be restarted automatically after the update.');
      }
      if (!(await confirm(`Install @belboy47/brc-agent@${check.latestVersion} now? [y/N]: `))) {
        io.write('Update cancelled.');
        await pauseScreen();
        continue;
      }

      if (st.running) {
        const stopRes = await stopAgent();
        io.write(stopRes.message);
        if (!stopRes.stopped && !stopRes.staleCleaned) {
          io.write(ansi('Update aborted because the running agent could not be stopped cleanly.', '31', color));
          await pauseScreen();
          continue;
        }
      }

      io.write(`Installing @belboy47/brc-agent@${check.latestVersion}...`);
      const res = await doInstallUpdate(check.installedVersion, check.latestVersion);
      if (!res.ok) {
        io.write(ansi(`Update failed: ${res.error}`, '31', color));
        io.write(`Recovery command: ${res.recoveryCommand}`);
      } else {
        io.write(ansi(`Updated to @belboy47/brc-agent@${check.latestVersion}.`, '32', color));
        io.write('Exit and relaunch `brc` to use the new version.');
      }
      await pauseScreen();
    }
  };

  try {
    for (;;) {
      clearScreen();
      const config = loadLocalConfig(deps.brcHome, platform);
      if (config.recoveredFromInvalid) {
        io.write(ansi(`Warning: ${config.recoveredFromInvalid}`, '33', color));
      }
      const creds = loadCreds();
      const status = getStatus();
      const relayState = status.running ? detectRelayStateFromLog(paths) : 'n/a';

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

      const raw = await readMenuKey('Select [0-7]: ');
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
          io.write(stopRes.message);
        }
        io.write('Exiting BRC manager.');
        return 0;
      } else if (choice === '0' || choice.toLowerCase() === 'q' || choice.toLowerCase() === 'exit') {
        const st = getStatus();
        if (st.running && st.record) {
          io.write(ansi(`Exiting BRC manager. Detached agent (PID ${st.record.pid}) remains running.`, '32', color));
        } else {
          io.write('Exiting BRC manager.');
        }
        return 0;
      }
    }
  } finally {
    if (ownedIO) io.close();
  }
}
