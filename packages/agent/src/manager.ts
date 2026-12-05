/**
 * Interactive terminal manager for Better Remote Commander (`brc`).
 *
 * Cross-platform (Linux, Windows, macOS) unified manager backed by the same
 * configuration, permission, directory, detached-process, extension, and
 * update modules as the manual CLI.
 */
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createTerminalPrompts } from './terminal-setup.js';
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

export function renderFeaturesSummary(opts: {
  config: LocalConfigState;
  running: boolean;
  record?: DetachedAgentRecord;
  pdfStatus: PdfBrowserStatus;
}): string {
  const { config, running, record, pdfStatus } = opts;
  const p = config.preferences;
  const savedLab = p.permissionProfile === 'lab-networking';
  const liveLab = running ? record?.mode === 'lab' : undefined;

  const fmt = (savedOn: boolean, liveOn?: boolean): string => {
    const s = savedOn ? 'ENABLED ' : 'DISABLED';
    if (!running || liveOn === undefined) return s;
    return savedOn === liveOn ? `${s} (live: ${liveOn ? 'ON' : 'OFF'})` : `${s} (live: ${liveOn ? 'ON' : 'OFF'} — restart required)`;
  };

  const pdfLabel = pdfStatus.enabled
    ? (pdfStatus.installed ? 'ENABLED (installed)' : 'ENABLED (not installed)')
    : (pdfStatus.installed ? 'DISABLED (cached on disk)' : 'DISABLED (not installed)');

  const caps = p.authorizedCapabilities.length ? p.authorizedCapabilities.join(', ') : 'none';
  const dirs = config.allowedDirectories.length ? `${config.allowedDirectories.length} configured` : 'default (OS permissions)';

  return [
    '',
    '--- Features & Modes (CLI Flags, Permissions & Extensions) ---',
    `  1) Detached execution   [--detach]             : ${fmt(p.detachByDefault, running ? true : undefined)}`,
    `  2) Laboratory mode      [--lab-mode]           : ${fmt(savedLab, liveLab)}`,
    `  3) Open browser pairing [--no-browser off/on]  : ${p.openBrowser ? 'ENABLED ' : 'DISABLED (--no-browser)'}`,
    `  4) Default plugins      [--no-plugins off/on]  : ${p.enablePlugins ? 'ENABLED ' : 'DISABLED (--no-plugins)'}`,
    `  5) PDF browser ext      [--enable-pdf-browser] : ${pdfLabel}`,
    `  6) Scoped capabilities  (profile: ${p.permissionProfile}) : ${caps}`,
    `  7) Permitted dirs       [--allow-dir]          : ${dirs}`,
    `  8) Restore all feature & permission defaults`,
    `  0) Back to main menu`,
    '',
  ].join('\n');
}

export function renderManagerDashboard(opts: {
  version: string;
  platform: NodeJS.Platform;
  config: LocalConfigState;
  creds: DeviceCredentials | null;
  running: boolean;
  record?: DetachedAgentRecord;
  relayState: string;
}): string {
  const { version, platform, config, creds, running, record, relayState } = opts;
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
  const stateLine = running && record
    ? `RUNNING (PID ${record.pid}, uptime ${formatUptime(record.startedAt)})`
    : 'STOPPED';
  const relayConn = running ? relayState : 'n/a (stopped)';

  const width = 78;
  const rule = '-'.repeat(width - 2);
  const row = (text: string) => '| ' + text.slice(0, width - 4).padEnd(width - 4, ' ') + ' |';

  const lines = [
    '',
    '+' + rule + '+',
    row(` BRC v${version} (${platform})  |  Better Remote Commander Interactive Manager`),
    '+' + rule + '+',
    row(` Agent State     : ${stateLine}`),
    row(` Relay Status    : ${relayConn}`),
    row(` Device Name     : ${device}`),
    row(` Relay Address   : ${relay}`),
    row(` Active Profile  : ${activeProfile}`),
    ...(running && activeProfile !== savedProfile
      ? [row(` Saved Profile   : ${savedProfile} (restart to apply)`)]
      : []),
    row(` Execution Mode  : ${execMode}`),
    '+' + rule + '+',
    '',
    '  1) Start agent                       7) Features & Modes (flags & toggles)',
    '  2) Stop agent                        8) Manage permissions & capabilities',
    '  3) Restart agent                     9) View agent logs',
    '  4) Display detailed agent status    10) Check for and install BRC updates',
    '  5) Configure relay & device name    11) Stop agent and exit manager',
    '  6) Manage permitted directories     12) Exit manager (leave agent running)',
    '',
  ];
  return lines.join('\n');
}

export async function runManager(deps: ManagerDeps): Promise<number> {
  const platform = deps.platform ?? process.platform;
  const uid = deps.uid ?? process.getuid?.();
  const paths = getDetachPaths(deps.brcHome);
  const ownedPrompts = !deps.io;
  const io: ManagerIO = deps.io ?? createTerminalPrompts(process.stdin, process.stdout);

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

  const offerControlledRestart = async (reason: string): Promise<void> => {
    const st = getStatus();
    if (!st.running) return;
    io.write(`\nNote: ${reason}`);
    if (await confirm('Restart the running agent now to apply changes? [y/N]: ')) {
      await handleRestart();
    } else {
      io.write('Changes saved. Restart the agent later (option 3) to apply them.');
    }
  };

  const handleStart = async (): Promise<boolean> => {
    const cfg = loadLocalConfig(deps.brcHome, platform);
    const creds = loadCreds();
    const st = getStatus();
    if (st.running && st.record) {
      io.write(`Agent is already running (PID ${st.record.pid}). Use option 3 to restart or option 2 to stop.`);
      return false;
    }
    const relay = cfg.preferences.relayUrl ?? creds?.relayUrl;
    if (!relay) {
      io.write('No relay address configured yet. Use option 5 to configure a relay address first.');
      return false;
    }
    if (cfg.preferences.permissionProfile === 'lab-networking') {
      if (platform === 'linux' && uid !== 0) {
        io.write('Error: lab-networking profile on Linux requires root (run `sudo brc`).');
        return false;
      }
      if (platform === 'win32' && !(deps.isAdmin ?? isWindowsAdmin())) {
        io.write('Error: lab-networking profile on Windows requires an elevated Administrator terminal.');
        return false;
      }
    }
    const args = buildManagerLaunchArgs(cfg.preferences, creds, platform);
    if (args.includes('--detach')) {
      io.write('Starting agent (will complete any required enrollment, then detach)...');
    } else {
      io.write('Starting agent in foreground mode (press Ctrl+C to stop and return to manager)...');
    }
    const res = await launchAgent(args);
    if (!res.ok) {
      io.write(`Start failed (exit code ${res.code})${res.message ? `: ${res.message}` : ''}.`);
      return false;
    }
    return true;
  };

  const handleStop = async (): Promise<void> => {
    const res = await stopAgent();
    io.write(res.message);
  };

  const handleRestart = async (): Promise<void> => {
    const st = getStatus();
    if (st.running) {
      const stopRes = await stopAgent();
      io.write(stopRes.message);
      if (!stopRes.stopped && !stopRes.staleCleaned) {
        io.write('Aborting restart because the existing instance could not be stopped.');
        return;
      }
    }
    await handleStart();
  };

  const handleConfigureRelay = async (): Promise<void> => {
    const cfg = loadLocalConfig(deps.brcHome, platform);
    const creds = loadCreds();
    const currentRelay = cfg.preferences.relayUrl ?? creds?.relayUrl ?? '';
    const currentName = cfg.preferences.deviceName ?? creds?.name ?? os.hostname();

    io.write(`\nCurrent relay: ${currentRelay || '(not set)'}`);
    io.write(`Current device name: ${currentName}`);

    const rawRelay = await io.ask(`Relay URL [${currentRelay || 'https://relay.example.com'}] (or "forget" to clear pairing): `);
    if (rawRelay === null) return;
    const trimmedRelay = rawRelay.trim();

    if (trimmedRelay.toLowerCase() === 'forget') {
      clearCreds();
      updateLocalConfig(({ preferences }) => {
        delete preferences.relayUrl;
      }, deps.brcHome, platform);
      io.write('Cleared saved relay URL and local pairing credentials.');
      return;
    }

    let nextRelay = currentRelay;
    if (trimmedRelay) {
      try {
        nextRelay = normalizeRelayUrl(trimmedRelay, true);
      } catch (err) {
        io.write(`Invalid relay URL: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }

    const rawName = await io.ask(`Device name [${currentName}]: `);
    if (rawName === null) return;
    let nextName = currentName;
    if (rawName.trim()) {
      const v = validateDeviceName(rawName);
      if (!v.valid || !v.value) {
        io.write(`Invalid device name: ${v.error}`);
        return;
      }
      nextName = v.value;
    }

    updateLocalConfig(({ preferences }) => {
      if (nextRelay) preferences.relayUrl = nextRelay;
      preferences.deviceName = nextName;
    }, deps.brcHome, platform);

    io.write(`Saved relay "${nextRelay || '(unset)'}" and device name "${nextName}".`);
    await offerControlledRestart('Relay/device settings changed.');
  };

  const handleDirectoriesMenu = async (): Promise<void> => {
    for (;;) {
      const cfg = loadLocalConfig(deps.brcHome, platform);
      const st = getStatus();
      const labActive = st.running ? st.record?.mode === 'lab' : cfg.preferences.permissionProfile === 'lab-networking';

      io.write('\n--- Permitted Directory Manager ---');
      if (cfg.allowedDirectories.length === 0) {
        io.write('Saved allowedDirectories: (none — default)');
      } else {
        cfg.allowedDirectories.forEach((d, idx) => io.write(`  ${idx + 1}) ${d}`));
      }
      for (const line of describeEffectiveFilesystemScope({
        savedAllowedDirectories: cfg.allowedDirectories,
        labSessionActive: labActive,
        platform,
      })) {
        io.write(`  ${line}`);
      }
      io.write('\n  1) Add directory');
      io.write('  2) Remove directory');
      io.write('  3) Restore default directory settings');
      io.write('  0) Back');

      const choice = await io.ask('Directories> ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const c = choice.trim();

      if (c === '1') {
        const input = await io.ask('Directory path to permit: ');
        if (!input || !input.trim()) continue;
        const v = validateDirectoryPath(input);
        if (!v.valid || !v.normalizedPath) {
          io.write(`Validation failed: ${v.error}`);
          continue;
        }
        if (v.isSymlink && v.realPath) {
          io.write(`Note: "${v.normalizedPath}" is a symlink resolving to "${v.realPath}". Storing normalized real path.`);
        }
        const target = v.realPath ?? v.normalizedPath;
        updateLocalConfig(({ allowedDirectories }) => {
          allowedDirectories.push(target);
        }, deps.brcHome, platform);
        io.write(`Added permitted directory: ${target}`);
        await offerControlledRestart('Directory policy updated.');
      } else if (c === '2') {
        if (cfg.allowedDirectories.length === 0) {
          io.write('No saved directories to remove.');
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
          io.write(`Removed permitted directory: ${removed}`);
          await offerControlledRestart('Directory policy updated.');
        } else {
          io.write('Directory not found in saved list.');
        }
      } else if (c === '3') {
        if (await confirm('Restore default directory settings (clear saved allowedDirectories)? [y/N]: ')) {
          updateLocalConfig(({ allowedDirectories }) => {
            allowedDirectories.length = 0;
          }, deps.brcHome, platform);
          io.write('Restored default directory settings.');
          await offerControlledRestart('Directory policy restored to defaults.');
        }
      } else {
        io.write('Choose 1, 2, 3, or 0.');
      }
    }
  };

  const handlePermissionsMenu = async (): Promise<void> => {
    for (;;) {
      const cfg = loadLocalConfig(deps.brcHome, platform);
      const st = getStatus();
      const prefs = cfg.preferences;
      const effective = resolveEffectivePermissions({
        profile: prefs.permissionProfile,
        authorizedCapabilities: prefs.authorizedCapabilities,
        savedAllowedDirectories: cfg.allowedDirectories,
        labSessionActive: prefs.permissionProfile === 'lab-networking',
      });

      io.write('\n--- Local Permission & Capability Management ---');
      io.write(`Saved profile:   ${prefs.permissionProfile}`);
      io.write(`Authorized caps: ${effective.authorizedCapabilities.length ? effective.authorizedCapabilities.join(', ') : '(none — default blocklist active)'}`);
      if (st.running && st.record) {
        io.write(`Running agent:   PID ${st.record.pid}, effective profile: ${st.record.profile ?? st.record.mode}`);
      }
      io.write('Note: Remote MCP callers cannot modify profiles, capabilities, or blockedCommands.');
      io.write('\n  1) Select standard profile (default protections)');
      io.write('  2) Select laboratory networking profile (Linux root / Windows Admin)');
      io.write('  3) Authorize a scoped capability group');
      io.write('  4) Revoke an authorized capability group');
      io.write('  5) Inspect all capability groups (permitted vs restricted)');
      io.write('  6) Restore default permission settings');
      io.write('  0) Back');

      const choice = await io.ask('Permissions> ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const c = choice.trim();

      if (c === '1') {
        updateLocalConfig(({ preferences }) => {
          preferences.permissionProfile = 'standard';
          preferences.authorizedCapabilities = [];
        }, deps.brcHome, platform);
        io.write('Selected standard permission profile.');
        await offerControlledRestart('Permission profile changed to standard.');
      } else if (c === '2') {
        if (await confirm('Authorize laboratory networking profile (temporary host scope + firewall/networking tools)? [y/N]: ')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'lab-networking';
            if (!preferences.authorizedCapabilities.includes('networking-firewall')) {
              preferences.authorizedCapabilities.push('networking-firewall');
            }
          }, deps.brcHome, platform);
          io.write('Selected laboratory networking profile.');
          await offerControlledRestart('Permission profile changed to lab-networking.');
        }
      } else if (c === '3') {
        io.write('\nAvailable scoped capability groups:');
        CAPABILITY_GROUPS.forEach((g, idx) => {
          const active = effective.authorizedCapabilities.includes(g.id) ? ' [AUTHORIZED]' : ' [restricted]';
          io.write(`  ${idx + 1}) ${g.id} (${g.riskLevel} risk)${active} - ${g.label}`);
        });
        const pick = await io.ask('Enter number or capability id to authorize: ');
        if (!pick || !pick.trim()) continue;
        const idx = Number.parseInt(pick.trim(), 10);
        const group = Number.isInteger(idx) && idx >= 1 && idx <= CAPABILITY_GROUPS.length
          ? CAPABILITY_GROUPS[idx - 1]
          : getCapabilityGroup(pick.trim().toLowerCase());
        if (!group) {
          io.write('Unknown capability group.');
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
          io.write(`Authorized capability group: ${group.id}`);
          await offerControlledRestart(`Capability "${group.id}" authorized locally.`);
        }
      } else if (c === '4') {
        if (!prefs.authorizedCapabilities.length) {
          io.write('No extra capabilities are currently authorized.');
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
          io.write('Capability not found in authorized list.');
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
        io.write(`Revoked capability group: ${targetId}`);
        await offerControlledRestart(`Capability "${targetId}" revoked.`);
      } else if (c === '5') {
        io.write('\nCapability inventory:');
        for (const g of CAPABILITY_GROUPS) {
          const status = effective.authorizedCapabilities.includes(g.id) ? 'PERMITTED' : 'RESTRICTED';
          io.write(`  [${status}] ${g.id} (${g.riskLevel}): ${g.label}`);
          io.write(`    Commands: ${g.commands.slice(0, 12).join(', ')}${g.commands.length > 12 ? ', ...' : ''}`);
        }
      } else if (c === '6') {
        if (await confirm('Restore default permission settings (standard profile, revoke all extra capabilities)? [y/N]: ')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = [];
          }, deps.brcHome, platform);
          io.write('Restored default permission settings.');
          await offerControlledRestart('Permission settings restored to defaults.');
        }
      } else {
        io.write('Choose 1-6 or 0.');
      }
    }
  };

  const handleFeaturesMenu = async (): Promise<void> => {
    for (;;) {
      const cfg = loadLocalConfig(deps.brcHome, platform);
      const st = getStatus();
      const pdf = getPdf();
      io.write(renderFeaturesSummary({
        config: cfg,
        running: st.running,
        record: st.record,
        pdfStatus: pdf,
      }));

      const choice = await io.ask('Features [1-8, 0=back]> ');
      if (choice === null || choice.trim() === '0' || choice.trim().toLowerCase() === 'b') return;
      const c = choice.trim();

      if (c === '1') {
        const next = !cfg.preferences.detachByDefault;
        updateLocalConfig(({ preferences }) => {
          preferences.detachByDefault = next;
        }, deps.brcHome, platform);
        io.write(`Detached execution (--detach) set to ${next ? 'ENABLED' : 'DISABLED'}.`);
      } else if (c === '2') {
        const currentlyLab = cfg.preferences.permissionProfile === 'lab-networking';
        if (currentlyLab) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = preferences.authorizedCapabilities.filter((x) => x !== 'networking-firewall');
          }, deps.brcHome, platform);
          io.write('Laboratory mode (--lab-mode) DISABLED (switched to standard profile).');
          await offerControlledRestart('Laboratory mode disabled.');
        } else {
          if (await confirm('Enable laboratory mode (--lab-mode: temporary host scope + firewall/networking tools; requires Linux root or Windows Admin)? [y/N]: ')) {
            updateLocalConfig(({ preferences }) => {
              preferences.permissionProfile = 'lab-networking';
              if (!preferences.authorizedCapabilities.includes('networking-firewall')) {
                preferences.authorizedCapabilities.push('networking-firewall');
              }
            }, deps.brcHome, platform);
            io.write('Laboratory mode (--lab-mode) ENABLED.');
            await offerControlledRestart('Laboratory mode enabled.');
          }
        }
      } else if (c === '3') {
        const next = !cfg.preferences.openBrowser;
        updateLocalConfig(({ preferences }) => {
          preferences.openBrowser = next;
        }, deps.brcHome, platform);
        io.write(`Open browser on pairing set to ${next ? 'ENABLED' : 'DISABLED (--no-browser)'}.`);
      } else if (c === '4') {
        const next = !cfg.preferences.enablePlugins;
        updateLocalConfig(({ preferences }) => {
          preferences.enablePlugins = next;
        }, deps.brcHome, platform);
        io.write(`Default plugins set to ${next ? 'ENABLED' : 'DISABLED (--no-plugins)'}.`);
        await offerControlledRestart('Plugin preference updated.');
      } else if (c === '5') {
        if (pdf.enabled) {
          const remove = await confirm('Disable PDF browser extension. Also remove cached files from disk? [y/N]: ');
          const res = doDisablePdf(remove);
          io.write(res.message);
        } else {
          if (await confirm('Install and enable the optional PDF browser extension (md-to-pdf / Chromium)? [y/N]: ')) {
            io.write('Installing PDF browser extension...');
            const res = await doEnablePdf();
            io.write(res.message);
          }
        }
      } else if (c === '6') {
        await handlePermissionsMenu();
      } else if (c === '7') {
        await handleDirectoriesMenu();
      } else if (c === '8') {
        if (await confirm('Restore all feature & permission defaults (standard profile, detached ON, plugins OFF, PDF browser OFF)? [y/N]: ')) {
          updateLocalConfig(({ preferences }) => {
            preferences.permissionProfile = 'standard';
            preferences.authorizedCapabilities = [];
            preferences.detachByDefault = platform === 'linux' || platform === 'win32' || platform === 'darwin';
            preferences.openBrowser = platform !== 'linux';
            preferences.enablePlugins = false;
            preferences.pdfBrowserEnabled = false;
          }, deps.brcHome, platform);
          io.write('Restored all feature and permission defaults.');
          await offerControlledRestart('Feature defaults restored.');
        }
      } else {
        io.write('Choose 1-8 or 0.');
      }
    }
  };

  const handleUpdates = async (): Promise<void> => {
    io.write('\nChecking npm registry for @belboy47/brc-agent updates...');
    const check = await doCheckUpdates(deps.version);
    if (!check.ok) {
      io.write(`Update check failed: ${check.error}`);
      io.write('Manual update command: npm update -g @belboy47/brc-agent');
      return;
    }
    io.write(`Installed version: ${check.installedVersion}`);
    io.write(`Latest version:    ${check.latestVersion}`);
    if (!check.updateAvailable) {
      io.write('You are already running the latest version.');
      return;
    }

    const st = getStatus();
    if (st.running && st.record) {
      io.write(`Note: A detached agent (PID ${st.record.pid}) is currently running and will be stopped before updating.`);
      io.write('The agent will NOT be restarted automatically after the update.');
    }
    if (!(await confirm(`Install @belboy47/brc-agent@${check.latestVersion} now? [y/N]: `))) {
      io.write('Update cancelled.');
      return;
    }

    if (st.running) {
      const stopRes = await stopAgent();
      io.write(stopRes.message);
      if (!stopRes.stopped && !stopRes.staleCleaned) {
        io.write('Update aborted because the running agent could not be stopped cleanly.');
        return;
      }
    }

    io.write(`Installing @belboy47/brc-agent@${check.latestVersion}...`);
    const res = await doInstallUpdate(check.installedVersion, check.latestVersion);
    if (!res.ok) {
      io.write(`Update failed: ${res.error}`);
      io.write(`Recovery command: ${res.recoveryCommand}`);
      return;
    }
    io.write(`Updated to @belboy47/brc-agent@${check.latestVersion}.`);
    io.write('Exit and relaunch `brc` to use the new version, then start the agent manually when ready.');
  };

  try {
    for (;;) {
      const config = loadLocalConfig(deps.brcHome, platform);
      if (config.recoveredFromInvalid) {
        io.write(`Warning: ${config.recoveredFromInvalid}`);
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
      }));

      const raw = await io.ask('Select an option [1-12]: ');
      if (raw === null) return 0;
      const choice = raw.trim();

      if (choice === '1') {
        await handleStart();
      } else if (choice === '2') {
        await handleStop();
      } else if (choice === '3') {
        await handleRestart();
      } else if (choice === '4') {
        const st = getStatus();
        io.write('\n' + st.message);
      } else if (choice === '5') {
        await handleConfigureRelay();
      } else if (choice === '6') {
        await handleDirectoriesMenu();
      } else if (choice === '7') {
        await handleFeaturesMenu();
      } else if (choice === '8') {
        await handlePermissionsMenu();
      } else if (choice === '9') {
        const logs = readLogs(50);
        io.write(`\n--- Agent Logs (${logs.logFile}) ---\n${logs.text}`);
      } else if (choice === '10') {
        await handleUpdates();
      } else if (choice === '11') {
        const st = getStatus();
        if (st.running) {
          const stopRes = await stopAgent();
          io.write(stopRes.message);
        }
        io.write('Exiting BRC manager.');
        return 0;
      } else if (choice === '12' || choice.toLowerCase() === 'q' || choice.toLowerCase() === 'exit') {
        const st = getStatus();
        if (st.running && st.record) {
          io.write(`Exiting BRC manager. Detached agent (PID ${st.record.pid}) remains running.`);
        } else {
          io.write('Exiting BRC manager.');
        }
        return 0;
      } else {
        io.write('Invalid selection. Choose a number from 1 to 12.');
      }
    }
  } finally {
    if (ownedPrompts) io.close();
  }
}
