#!/usr/bin/env node
/**
 * BRC agent CLI.
 *   brc-agent --relay https://rdp.example.com [--name "My PC"] [--no-browser] [--debug]
 *   brc-agent                          interactive: first run asks for the relay URL; a saved connection auto-connects after 4 s (Enter = now, M = settings)
 *   brc-agent --setup                  open the connection settings menu
 *   brc-agent --forget-relay | --logout   forget the saved relay URL and local pairing, then exit
 *   brc-agent --non-interactive        never prompt or wait (used by the background service)
 *   brc-agent --compact | --verbose    console style (default: compact on a terminal)
 *   brc-agent --relay <url> --token <t> --device-id <id>   (dev: skip pairing, pre-issued token)
 *   brc-agent --install-service | --uninstall-service       run as a background service (saved credentials)
 *   brc-agent --no-plugins             run without plugin set-up (no default plugin installs this run)
 *   brc-agent --lab-mode               foreground root Linux lab session (temporary filesystem scope; existing command policy remains)
 *
 * Plugins (each prints a result and exits):
 *   brc-agent --list-plugins
 *   brc-agent --add-plugin <id>        re-add a default plugin (playwright, computer-use, ast-grep, rtk, serena, markitdown)
 *   brc-agent --add-plugin <id> --npm <pkg>@<ver> | --pypi <pkg>==<ver> | --command "<cmd> <args...>" | --url <https url>
 *                                      [--env KEY=VALUE ...] [--name "<display name>"]
 *   brc-agent --remove-plugin <id>
 *   brc-agent --enable-plugin <id> | --disable-plugin <id>
 *   brc-agent --update-plugins         latest versions for the default plugins, then reinstall them
 * Env: BRC_RELAY, BRC_NAME, BRC_TOKEN, BRC_DEVICE_ID, BRC_HOME, BRC_DEBUG, BRC_PLUGINS=none (same as --no-plugins)
 */
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { applyLegacyEnv } from 'brc-shared';
applyLegacyEnv();
import { WsClient } from './transport/ws-client.js';
import { pairDevice, loadCredentials, clearCredentials, type DeviceCredentials } from './transport/pairing.js';
import { callTool, listTools } from './dispatcher.js';
import { VERSION as CORE_VERSION } from './core/version.js';
import { setCurrentClient } from './context.js';
import { activity } from './runtime/activity.js';
import { listenForTerminalShortcuts } from './terminal-shortcuts.js';
import { createTerminalPrompts, resolveStartupConnection, shouldPromptForConnection, type ConnectionOptions } from './terminal-setup.js';
import { consoleBanner, controlHint, connectionPanel, recentActivity, type AgentTerminal } from './terminal-ui.js';
import {
  DETACH_NONCE_ENV,
  DETACH_WORKER_FLAG,
  acquireInstanceLock,
  consumeDetachHandoff,
  getDetachedStatus,
  inspectDetachedInstance,
  launchDetachedAgent,
  readDetachedLogs,
  registerDetachedProcess,
  removeStateFileIfUnownedOrMatching,
  stopDetachedAgent,
  updateDetachedRelayState,
  validateDetachLaunch,
} from './runtime/detach.js';

const AGENT_VERSION = '3.1.4';

function arg(name: string, env?: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return (env && process.env[env]) || def;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const debug = flag('debug') || process.env.BRC_DEBUG === '1';
if (debug) process.env.BRC_DEBUG = '1';
if (flag('verbose') || debug) activity.setConsoleMode('verbose');
else if (flag('compact')) activity.setConsoleMode('compact');
const log = (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => activity.log(level, msg);

if (flag('version') || process.argv.includes('-v')) {
  console.log(`brc ${AGENT_VERSION} (core ${CORE_VERSION})`);
  process.exit(0);
}

if (flag('help') || process.argv.includes('-h')) {
  console.log([
    `brc v${AGENT_VERSION} — Better Remote Commander unified CLI & interactive manager`,
    '',
    'Interactive manager:',
    '  brc                            open the interactive BRC manager (when run in a TTY)',
    '                                 (non-interactive no-arg runs connect using saved config)',
    '',
    'Connection & enrollment:',
    '  --relay <base-url>             relay base URL (e.g. https://relay.example.com)',
    '  --name <name>                  device name shown in connected clients (default: hostname)',
    '  --no-browser                   print pairing URL instead of opening a browser',
    '  --token <t> --device-id <id>   skip pairing with a pre-issued token (requires --relay)',
    '  --setup                        open the connection settings menu',
    '  --forget-relay | --logout      forget saved relay URL and local pairing, then exit',
    '  --non-interactive              never prompt or wait; use saved credentials or --relay',
    '',
    'Permissions & laboratory mode (Linux & Windows):',
    '  --allow-dir <path>             restrict file tools to a directory (repeatable; persisted)',
    '  --lab-mode                     Linux root / Windows Admin lab session: temporary host scope',
    '                                 + authorized firewall/networking tools (iptables/nft/ufw/ip/tc',
    '                                 on Linux; netsh/route/ipconfig/wg on Windows); unrelated',
    '                                 blocklist protections remain active; never persisted',
    '  --unrestricted                 local opt-in: disables BRC command blocklist & directory allowlist',
    '                                 (relay auth & OS user permissions remain active; never remote)',
    '',
    'Detached execution & lifecycle (Linux, Windows & macOS):',
    '  --detach                       complete local authorization/pairing, then detach so the',
    '                                 agent survives terminal/SSH close (no boot service created)',
    '  --status                       show status of the detached BRC agent instance',
    '  --stop                         gracefully stop the detached BRC agent instance',
    '  --restart                      gracefully stop and relaunch the detached BRC agent',
    '  --logs [--lines <N>]           show the last N lines (default 50) of detached agent logs',
    '',
    'Optional extensions (on-demand; not downloaded during npm install):',
    '  --enable-pdf-browser           install & enable optional md-to-pdf / Chromium extension',
    '  --disable-pdf-browser          disable optional PDF browser extension',
    '  --pdf-browser-status           show optional PDF browser extension status',
    '',
    'Background service, plugins & diagnostics:',
    '  --install-service [--service-log] | --uninstall-service   OS login service management',
    '  --no-plugins                   run without default plugin installs this session',
    '  --list-plugins | --add-plugin <id> | --remove-plugin <id> | --enable-plugin <id> | --disable-plugin <id> | --update-plugins',
    '  --compact | --verbose | --debug   console verbosity',
    '  --version | -v                 print installed BRC version and exit',
    '  --help | -h                    print this help message and exit',
    '',
    'Examples:',
    '  brc',
    '  brc --relay https://relay.example.com --name server-01 --no-browser --no-plugins',
    '  sudo brc --relay https://relay.example.com --name lab-01 --lab-mode --detach --no-browser --no-plugins',
    '  brc --status | brc --logs --lines 100 | brc --restart | brc --stop',
    '',
    'Migration (v3.0.0):',
    '  `brc` replaces the previous `brc-agent` and `brc-lab-agent` executables.',
    'Limitations:',
    '  --lab-mode requires Linux root or Windows Administrator and cannot be combined with --allow-dir or --install-service.',
    'While running in a foreground terminal: M settings, S status, L recent activity, V compact/verbose, ? help, Ctrl+C stop.',
  ].join('\n'));
  process.exit(0);
}

// Unified entry point: no arguments in an interactive TTY opens the BRC Manager.
if (process.argv.slice(2).length === 0 && !!process.stdin.isTTY && !!process.stdout.isTTY) {
  const { runManager } = await import('./manager.js');
  const code = await runManager({
    version: AGENT_VERSION,
    cliPath: fileURLToPath(new URL('./cli.js', import.meta.url)),
  });
  process.exit(code);
}

// Optional PDF browser extension management (on-demand).
if (flag('pdf-browser-status')) {
  const { getPdfBrowserStatus } = await import('./runtime/pdf-browser.js');
  const st = getPdfBrowserStatus();
  console.log(`PDF browser extension: ${st.enabled ? 'enabled' : 'disabled'} (${st.installed ? 'installed' : 'not installed'}) [${st.extensionDir}]`);
  process.exit(0);
}
if (flag('enable-pdf-browser')) {
  const { enablePdfBrowser } = await import('./runtime/pdf-browser.js');
  const res = await enablePdfBrowser();
  console.log(res.message);
  process.exit(res.ok ? 0 : 1);
}
if (flag('disable-pdf-browser')) {
  const { disablePdfBrowser } = await import('./runtime/pdf-browser.js');
  const res = disablePdfBrowser(undefined, { removeFiles: flag('remove-files') });
  console.log(res.message);
  process.exit(0);
}

// Detached lifecycle management commands (read-only status/logs or graceful stop/restart).
if (flag('status')) {
  const res = getDetachedStatus();
  console.log(res.message);
  process.exit(res.running ? 0 : 1);
}
if (flag('stop')) {
  const res = await stopDetachedAgent();
  console.log(res.message);
  process.exit(0);
}
if (flag('logs')) {
  const linesArg = arg('lines');
  const logsIdx = process.argv.indexOf('--logs');
  const positional = logsIdx >= 0 && process.argv[logsIdx + 1] && /^\d+$/.test(process.argv[logsIdx + 1]) ? process.argv[logsIdx + 1] : undefined;
  const count = Number(linesArg ?? positional ?? 50);
  const res = readDetachedLogs(Number.isFinite(count) ? count : 50);
  console.log(res.text);
  process.exit(res.exists ? 0 : 1);
}

if (flag('restart')) {
  const { spawnSync } = await import('node:child_process');
  const { loadLocalConfig } = await import('./runtime/manager-config.js');
  const { buildManagerLaunchArgs } = await import('./manager.js');
  const prev = inspectDetachedInstance(undefined, undefined, true);
  if (prev.state === 'running') {
    const stopRes = await stopDetachedAgent();
    console.log(stopRes.message);
    if (!stopRes.stopped && !stopRes.staleCleaned) {
      console.error('Could not stop the existing detached instance; aborting restart.');
      process.exit(1);
    }
  } else if (prev.state === 'stale') {
    console.log(`Cleared stale detached process record for PID ${prev.record.pid}.`);
  }

  const detachSupported = process.platform === 'linux' || process.platform === 'win32' || process.platform === 'darwin';
  const forwarded = process.argv.slice(2).filter((a) => a !== '--restart');
  let nextArgs: string[];
  if (forwarded.length > 0) {
    nextArgs = forwarded;
    if (detachSupported && !nextArgs.includes('--detach')) {
      nextArgs.push('--detach');
    }
  } else if (prev.state === 'running' && prev.record.argvSummary.length > 0) {
    nextArgs = prev.record.argvSummary.filter((a) => a !== '--non-interactive');
    if (detachSupported && !nextArgs.includes('--detach')) {
      nextArgs.push('--detach');
    }
  } else {
    const cfg = loadLocalConfig();
    nextArgs = buildManagerLaunchArgs(cfg.preferences, loadCredentials(), process.platform);
  }

  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
  const res = spawnSync(process.execPath, [cliPath, ...nextArgs], { stdio: 'inherit' });
  process.exit(res.status ?? 1);
}

const detachMode = flag('detach');
const detachedWorker = process.argv.includes(DETACH_WORKER_FLAG);
const labMode = flag('lab-mode');
const unrestrictedMode = flag('unrestricted');

if (detachMode) {
  try {
    validateDetachLaunch(process.argv.slice(2), process.platform);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}

if (detachedWorker) {
  const nonce = process.env[DETACH_NONCE_ENV];
  delete process.env[DETACH_NONCE_ENV];
  try {
    consumeDetachHandoff(labMode ? 'lab' : 'standard', nonce);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
  // Ignore SIGHUP so SSH session disconnect does not terminate the detached worker.
  process.on('SIGHUP', () => {});
}

if (labMode) {
  const { validateLabLaunch } = await import('./runtime/lab-mode.js');
  try {
    validateLabLaunch(
      process.argv.slice(2),
      process.platform,
      process.getuid?.(),
      !!process.stdin.isTTY && !!process.stdout.isTTY,
      { detachedWorker },
    );
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}

if (detachMode) {
  const existing = inspectDetachedInstance(undefined, undefined, true);
  if (existing.state === 'running') {
    console.error(`A detached BRC agent is already running (PID ${existing.record.pid}, mode: ${existing.record.mode}, device: "${existing.record.name}").`);
    console.error('Use `brc --status` to inspect or `brc --stop` before starting a new instance.');
    process.exit(2);
  }
  if (existing.state === 'stale') {
    console.log(`Cleared stale detached process record for PID ${existing.record.pid}.`);
  }
}

if (flag('logout') || flag('forget-relay')) {
  try {
    console.log(clearCredentials() ? 'Saved relay URL and local pairing forgotten. Projects and settings were not changed.' : 'No saved relay or pairing.');
    console.log('This does not revoke the device on the old relay; remove it there separately.');
    if (process.env.BRC_RELAY || process.env.BRC_TOKEN) console.log('BRC_RELAY/BRC_TOKEN environment values are unchanged.');
    process.exit(0);
  } catch {
    console.error('Could not forget the saved pairing. Check permissions on the agent state directory.');
    process.exit(1);
  }
}
if (process.argv.some((a) => /^--(list-plugins|add-plugin|remove-plugin|enable-plugin|disable-plugin|update-plugins)$/.test(a))) {
  const { runPluginCommand } = await import('./plugins/cli-commands.js');
  const code = await runPluginCommand(process.argv.slice(2), debug);
  if (code !== null) process.exit(code);
}
if (flag('install-service') || flag('uninstall-service')) {
  const { installService, uninstallService } = await import('./service.js');
  try {
    if (flag('uninstall-service')) { console.log(uninstallService()); process.exit(0); }
    if (!loadCredentials()) { console.error('Pair first: run the agent once interactively (or with --relay <url>), then --install-service.'); process.exit(2); }
    // Service uses saved credentials; only pass through policy/debug flags.
    const keep = new Set(['--debug', '--allow-dir', '--no-plugins']);
    const passthrough: string[] = [];
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i++) {
      if (!keep.has(argv[i])) continue;
      passthrough.push(argv[i]);
      if (argv[i] === '--allow-dir' && argv[i + 1]) passthrough.push(argv[++i]);
    }
    console.log(installService(passthrough, flag('service-log')));
  } catch (e) { console.error(`Service setup failed: ${e instanceof Error ? e.message : String(e)}`); process.exit(1); }
  process.exit(0);
}

// --allow-dir <path> (repeatable): restrict tools to these directories (agent-side policy, persisted in config)
const allowDirs = process.argv.flatMap((a, i, all) => (a === '--allow-dir' && all[i + 1] ? [all[i + 1]] : []));
if (unrestrictedMode) {
  const { configManager } = await import('./core/config-manager.js');
  configManager.enableUnrestrictedSession();
  console.log('UNRESTRICTED MODE: local operator disabled BRC command blocklist & directory allowlist for this session; relay auth and OS permissions remain active.');
} else if (labMode) {
  const { configManager } = await import('./core/config-manager.js');
  configManager.enableLabSession();
  console.log('LAB MODE: temporary Linux / scope + authorized networking/firewall commands; unrelated blocklist rules and relay authentication remain active.');
} else if (allowDirs.length) {
  const { configManager } = await import('./core/config-manager.js');
  await configManager.setValue('allowedDirectories', allowDirs);
  console.log(`allowedDirectories set to: ${allowDirs.join(', ')}`);
}

const ambientEnv = (explicitFlag: string) => !(flag('auto-connect') && !flag('non-interactive') && !process.argv.includes(explicitFlag));
const connection: ConnectionOptions = {
  interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
  setup: flag('setup'), autoConnect: flag('auto-connect'), nonInteractive: flag('non-interactive'),
  // In the interactive --auto-connect flow the saved pairing is authoritative: a stale BRC_RELAY/BRC_TOKEN in the environment
  // must not silently restore a server the user changed or forgot. Explicit --relay/--token/--device-id flags still win.
  relay: arg('relay', ambientEnv('--relay') ? 'BRC_RELAY' : undefined), token: arg('token', ambientEnv('--token') ? 'BRC_TOKEN' : undefined), deviceId: arg('device-id', ambientEnv('--device-id') ? 'BRC_DEVICE_ID' : undefined),
  name: arg('name', 'BRC_NAME', os.hostname())!,
  noBrowser: flag('no-browser'),
};
const startupAbort = new AbortController();
connection.signal = startupAbort.signal;
const stopStartup = () => startupAbort.abort(new DOMException('Startup cancelled.', 'AbortError'));
process.once('SIGINT', stopStartup);
process.once('SIGTERM', stopStartup);
let prompts: ReturnType<typeof createTerminalPrompts> | undefined;
let creds: DeviceCredentials | null = null;
let startupExitCode = 0;
try {
  await activity.start().catch(() => console.error('Could not remove an old diagnostic file; live logging remains enabled.'));
  // readline is opened only when a menu is actually needed, so it never competes with shortcuts.
  const getPrompts = () => (prompts ??= createTerminalPrompts(process.stdin, process.stdout, startupAbort.signal));
  const lazyPrompts = shouldPromptForConnection(connection) ? {
    ask: (message: string) => getPrompts().ask(message),
    write: (message: string) => getPrompts().write(message),
    get signal() { return prompts?.signal ?? startupAbort.signal; },
  } : undefined;
  creds = await resolveStartupConnection(connection, lazyPrompts);
} catch (error) {
  if (!startupAbort.signal.aborted && !prompts?.signal?.aborted) {
    console.error(`Startup: ${error instanceof Error ? error.message : 'Connection setup failed.'}`);
    startupExitCode = 2;
  }
} finally {
  prompts?.close();
  process.removeListener('SIGINT', stopStartup);
  process.removeListener('SIGTERM', stopStartup);
}
if (!creds) {
  await activity.close();
  process.exit(startupExitCode);
}

if (detachMode) {
  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
  const manualToken = creds.pairedAt === 'manual' ? creds.deviceToken : undefined;
  const launched = await launchDetachedAgent({
    cliPath,
    originalArgv: process.argv.slice(2),
    relayUrl: creds.relayUrl,
    name: creds.name,
    deviceId: creds.deviceId,
    labMode,
    manualToken,
  });
  await activity.close();
  if (!launched.ok || !launched.record) {
    console.error(`Failed to start detached agent: ${launched.error ?? 'Unknown error'}`);
    if (launched.logTail) {
      console.error('\nRecent log output:\n' + launched.logTail);
    }
    process.exit(1);
  }
  const r = launched.record;
  console.log([
    `Detached BRC agent started.`,
    `  PID:     ${r.pid}`,
    `  Mode:    ${r.mode === 'lab' ? 'LAB (temporary / scope + authorized networking)' : 'STANDARD'}`,
    `  Device:  ${r.name} [${r.deviceId}]`,
    `  Relay:   ${r.relayUrl}`,
    `  Log:     ${r.logFile}`,
    `Manage: brc --status | brc --logs | brc --restart | brc --stop`,
  ].join('\n'));
  process.exit(0);
}

const cliFilePath = fileURLToPath(new URL('./cli.js', import.meta.url));
const instanceLock = acquireInstanceLock({
  deviceId: creds.deviceId,
  name: creds.name,
  mode: labMode ? 'lab' : 'standard',
  detached: detachedWorker,
  cliPath: cliFilePath,
});
if (!instanceLock.acquired) {
  const ownerDesc = instanceLock.owner
    ? `PID ${instanceLock.owner.pid}, ${instanceLock.owner.detached ? 'detached' : 'foreground'}`
    : 'another process';
  console.error(
    `Another BRC agent is already running for device "${creds.name}" [${creds.deviceId}] (${ownerDesc}). Stop it first (e.g. "brc --stop") before starting another instance.`,
  );
  await activity.close();
  process.exit(1);
}
let releaseInstanceLock: (() => void) | undefined = instanceLock.release;
process.once('exit', () => releaseInstanceLock?.());

if (detachedWorker) {
  const { configManager } = await import('./core/config-manager.js');
  await configManager.init();
  const eff = configManager.getEffectivePermissions();
  registerDetachedProcess({
    mode: labMode ? 'lab' : 'standard',
    profile: eff.profile,
    relayState: 'connecting',
    authorizedCapabilities: eff.authorizedCapabilities,
    effectiveAllowedDirectories: eff.filesystemScope === 'root' ? ['/'] : eff.filesystemScope,
    name: creds.name,
    relayUrl: creds.relayUrl,
    deviceId: creds.deviceId,
    version: AGENT_VERSION,
    cliPath: cliFilePath,
    argvSummary: process.argv.slice(2).filter((a) => a !== DETACH_WORKER_FLAG && a !== '--token'),
  });
}

const { registerInstaller } = await import('./plugins/installer.js');
registerInstaller();
const pluginsOff = flag('no-plugins') || (process.env.BRC_PLUGINS ?? '').toLowerCase() === 'none';
setCurrentClient({ name: 'brc-agent', version: AGENT_VERSION });
const tools = listTools();
const terminalInfo: AgentTerminal = { name: creds.name, relay: creds.relayUrl, deviceId: creds.deviceId, version: AGENT_VERSION, coreVersion: CORE_VERSION, tools: tools.length, mode: labMode ? 'lab' : 'standard' };
const visualConsole = !!process.stdout.isTTY && !connection.nonInteractive;
console.log(visualConsole ? consoleBanner(terminalInfo) : `brc-agent ${AGENT_VERSION} (core ${CORE_VERSION}) - ${tools.length} tools - "${creds.name}" [${creds.deviceId}] -> ${creds.relayUrl}`);

// Default plugins: set up in the background once the relay connection is up (or after 10 s
// without one), so plugin installs never delay connecting. Later starts only check files on disk.
let pluginSetupStarted = false;
const startPluginSetup = () => {
  if (pluginSetupStarted || pluginsOff) return;
  pluginSetupStarted = true;
  import('./plugins/first-run.js')
    .then(({ ensureDefaultPlugins }) => ensureDefaultPlugins(log))
    .then((r) => { if (r.queued.length) void r.done.then(() => log('info', 'plugins: background set-up finished')); })
    .catch((e) => log('warn', `plugin set-up failed: ${e instanceof Error ? e.message : String(e)}`));
};
if (!pluginsOff) setTimeout(startPluginSetup, 10_000).unref();

// Bounded, unref'd cache maintenance (RAM caches + owned scratch); stopped on shutdown.
void import('./runtime/resource-limits.js').then(({ startResourceMaintenance }) => startResourceMaintenance()).catch(() => {});

const runningAbort = new AbortController();
const foregroundControls = !connection.nonInteractive && (connection.interactive || !!connection.autoConnect);
const settingsHint = controlHint(!!process.stdin.isTTY);
let activeCredentials: DeviceCredentials = creds;
let client: WsClient;
let shortcuts: ReturnType<typeof listenForTerminalShortcuts> | undefined;
let livePrompts: ReturnType<typeof createTerminalPrompts> | undefined;
let settingsOpen = false;
let shuttingDown = false;

function armShortcuts(): void {
  shortcuts?.close();
  shortcuts = undefined;
  if (!foregroundControls || shuttingDown || settingsOpen || process.stdin.destroyed || process.stdin.readableEnded) return;
  shortcuts = listenForTerminalShortcuts(process.stdin, (choice) => {
    if (choice === 'settings') void openSettings();
    else if (choice === 'status') console.log(connectionPanel(client.status(), { ...terminalInfo, name: activeCredentials.name, relay: activeCredentials.relayUrl }));
    else if (choice === 'activity') console.log(recentActivity(activity.recent(), 10));
    else if (choice === 'verbose') {
      activity.setConsoleMode(activity.getConsoleMode() === 'compact' ? 'verbose' : 'compact');
      console.log('  Console mode: ' + activity.getConsoleMode());
    } else if (choice === 'help') console.log(settingsHint);
    else if (choice === 'exit') shutdown('Ctrl+C');
  }, { signal: runningAbort.signal, liveCommands: true });
}

function start(c: DeviceCredentials): void {
  activeCredentials = c;
  const next: WsClient = new WsClient({
    relayUrl: c.relayUrl, token: c.deviceToken, deviceId: c.deviceId, name: c.name,
    agentVersion: AGENT_VERSION, coreVersion: CORE_VERSION, tools, callTool, log,
    onConnected: () => {
      if (detachedWorker) updateDetachedRelayState('connected');
      if (!pluginSetupStarted) setImmediate(startPluginSetup);
    },
    onDisconnected: () => {
      if (detachedWorker) updateDetachedRelayState('reconnecting');
    },
    onReplaced: (reason) => {
      if (shuttingDown || client !== next) return;
      log('error', `Another BRC agent connected with the same deviceId (${reason}); stopping this instance to prevent a reconnect loop.`);
      shutdown('Replaced by another BRC agent instance');
    },
    onUnauthorized: async () => {
      if (shuttingDown || client !== next) return true;
      if (c.pairedAt === 'manual') return false;
      log('warn', 'Relay rejected our device token; re-pairing');
      // The old pairing is replaced only when the new one is approved (pairDevice saves it).
      const fresh = await pairDevice({ relayUrl: c.relayUrl, name: c.name, deviceId: c.deviceId, openBrowser: !connection.noBrowser, log: (m) => console.log(m), signal: runningAbort.signal });
      if (shuttingDown || client !== next) return true;
      next.stop();
      start(fresh);
      return true;
    },
  });
  client = next;
  client.start();
}

async function openSettings(): Promise<void> {
  if (settingsOpen || shuttingDown) return;
  if (!client.pauseForSettings()) { log('info', 'Tools are still running. Press M again when idle; no work was interrupted.'); return; }
  const paused = client;
  settingsOpen = true;
  shortcuts?.close(); shortcuts = undefined;
  const resumeLogs = activity.pauseConsole();
  let forgotten = false;
  try {
    livePrompts = createTerminalPrompts(process.stdin, process.stdout, runningAbort.signal);
    livePrompts.write('Connection settings: new tool calls are paused; the relay connection stays alive.');
    const next = await resolveStartupConnection(
      { ...connection, setup: true, autoConnect: false, returnToAgent: true, relay: undefined, token: undefined, deviceId: undefined, signal: runningAbort.signal },
      livePrompts,
      {
        // Fall back to the live credentials only until the owner forgets them.
        load: () => loadCredentials() ?? (forgotten ? null : activeCredentials),
        clear: () => {
          const removed = clearCredentials();
          forgotten = true;
          paused.stop(); // stop the old socket and its reconnect timer right away
          livePrompts?.write('Old relay disconnected. Enter the new relay URL below.');
          return removed;
        },
        pair: pairDevice,
      },
    );
    if (shuttingDown) return;
    if (!next && forgotten) { shutdown('Saved connection forgotten'); return; }
    if (next && (forgotten || next.relayUrl !== activeCredentials.relayUrl || next.deviceId !== activeCredentials.deviceId || next.deviceToken !== activeCredentials.deviceToken)) {
      paused.stop();
      start(next);
    }
  } catch (error) {
    if (!shuttingDown) console.error(`Settings: ${error instanceof Error ? error.message : 'Connection setup failed.'}`);
    if (forgotten && !shuttingDown) shutdown('Saved connection forgotten');
  } finally {
    livePrompts?.close(); livePrompts = undefined;
    paused.resumeAfterSettings();
    settingsOpen = false;
    resumeLogs();
    if (!shuttingDown) { console.log(`Back to live logs. ${settingsHint}`); armShortcuts(); }
  }
}

function shutdown(reason: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  shortcuts?.close(); shortcuts = undefined;
  console.log(`\n${reason}; stopping agent`);
  runningAbort.abort();
  livePrompts?.close();
  client?.stop();
  import('./runtime/resource-limits.js').then(({ stopResourceMaintenance }) => stopResourceMaintenance()).catch(() => {});
  import('./runtime/worker-coordination.js').then(({ workerCoordinator }) => workerCoordinator.clear()).catch(() => {});
  // Persist debounced background config writes (usage stats) and stop plugin processes, bounded wait.
  const exit = () => {
    if (detachedWorker) removeStateFileIfUnownedOrMatching(undefined, process.pid);
    releaseInstanceLock?.();
    process.exit(0);
  };
  const timer = setTimeout(exit, 2500);
  Promise.allSettled([
    import('./core/config-manager.js').then(({ configManager }) => configManager.flush()),
    import('./plugins/host.js').then(({ stopAllPlugins }) => stopAllPlugins()),
    activity.close(),
  ]).finally(() => { clearTimeout(timer); setTimeout(exit, 50); });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start(creds);
if (foregroundControls) {
  console.log(settingsHint);
  armShortcuts();
}