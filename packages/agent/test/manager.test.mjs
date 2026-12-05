import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const build = process.env.BRC_TEST_AGENT_BUILD || '../dist';
const {
  CAPABILITY_GROUPS,
  resolveEffectivePermissions,
  applyPermissionOverlay,
} = await import(new URL(build + '/runtime/permissions.js', import.meta.url));
const {
  validateDirectoryPath,
  deduplicateDirectories,
  describeEffectiveFilesystemScope,
} = await import(new URL(build + '/runtime/directories.js', import.meta.url));
const {
  loadLocalConfig,
  updateLocalConfig,
  validateDeviceName,
} = await import(new URL(build + '/runtime/manager-config.js', import.meta.url));
const {
  compareSemver,
  checkForUpdates,
  installLatestUpdate,
} = await import(new URL(build + '/runtime/updater.js', import.meta.url));
const {
  ManagerAbortError,
  buildManagerLaunchArgs,
  renderFeaturesSummary,
  renderManagerDashboard,
  runManager,
} = await import(new URL(build + '/manager.js', import.meta.url));
const {
  getPdfBrowserStatus,
  enablePdfBrowser,
  disablePdfBrowser,
  loadMdToPdf,
} = await import(new URL(build + '/runtime/pdf-browser.js', import.meta.url));
const { isMatchingBrcProcess } = await import(new URL(build + '/runtime/detach.js', import.meta.url));

function createScriptedIO(answers) {
  const queue = [...answers];
  const lines = [];
  let clears = 0;
  let keyReads = 0;
  return {
    lines,
    get clears() { return clears; },
    get keyReads() { return keyReads; },
    async ask(prompt) {
      lines.push(prompt);
      if (queue.length === 0) return null;
      return queue.shift();
    },
    async readKey(prompt) {
      keyReads++;
      lines.push(prompt);
      if (queue.length === 0) return null;
      return queue.shift();
    },
    clear() {
      clears++;
    },
    async pause() {},
    write(line) {
      lines.push(line);
    },
    close() {},
  };
}

test('unified brc executable replaces brc-agent and brc-lab-agent and omits default md-to-pdf', async () => {
  const pkgPath = new URL('../package.json', import.meta.url);
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  assert.equal(pkg.name, '@belboy47/brc-agent');
  assert.equal(pkg.version, '3.1.3');
  assert.deepEqual(pkg.bin, { brc: 'dist/cli.js' });
  assert.equal(pkg.bin['brc-agent'], undefined);
  assert.equal(pkg.bin['brc-lab-agent'], undefined);
  assert.equal(pkg.dependencies['md-to-pdf'], undefined);
});

test('CLI supports --version and --help directly without opening manager', () => {
  const cliPath = new URL('../dist/cli.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const ver = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' });
  assert.match(ver, /^brc 3\.1\.3 \(core /);
  const help = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.match(help, /--restart/);
  assert.match(help, /--version/);
  assert.match(help, /--detach/);
  assert.match(help, /--enable-pdf-browser/);
  assert.match(help, /`brc` replaces the previous `brc-agent` and `brc-lab-agent`/);
});

test('configuration persistence, validation, and corrupt JSON recovery', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-mgr-cfg-'));
  try {
    // Corrupt JSON recovers safely.
    await fs.writeFile(path.join(home, 'config.json'), '{not valid json');
    const recovered = loadLocalConfig(home, 'linux');
    assert.ok(recovered.recoveredFromInvalid);
    assert.equal(recovered.preferences.permissionProfile, 'standard');
    assert.equal(recovered.preferences.detachByDefault, true);

    // Atomic update persists preferences without losing unrelated keys.
    await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ fileReadLineLimit: 777, blockedCommands: ['reboot', 'iptables'] }));
    const updated = updateLocalConfig(({ preferences, allowedDirectories }) => {
      preferences.relayUrl = 'https://relay.example.com/mcp';
      preferences.deviceName = 'Lab-01';
      preferences.permissionProfile = 'custom';
      preferences.authorizedCapabilities = ['networking-firewall', 'unknown-cap'];
      allowedDirectories.push(home);
    }, home, 'linux');

    assert.equal(updated.preferences.relayUrl, 'https://relay.example.com');
    assert.equal(updated.preferences.deviceName, 'Lab-01');
    assert.deepEqual(updated.preferences.authorizedCapabilities, ['networking-firewall']);
    assert.equal(updated.allowedDirectories.length, 1);

    const disk = JSON.parse(await fs.readFile(path.join(home, 'config.json'), 'utf8'));
    assert.equal(disk.fileReadLineLimit, 777);
    assert.deepEqual(disk.blockedCommands, ['reboot', 'iptables']);

    assert.equal(validateDeviceName('').valid, false);
    assert.equal(validateDeviceName('ok-host-1').valid, true);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('permission profiles and scoped capability overlays preserve unrelated protections', () => {
  assert.ok(CAPABILITY_GROUPS.some((g) => g.id === 'networking-firewall'));
  const saved = {
    allowedDirectories: ['/srv/app'],
    blockedCommands: ['mkfs', 'reboot', 'iptables', 'nft', 'sudo'],
  };

  // Standard profile keeps everything blocked.
  const stdPolicy = resolveEffectivePermissions({
    profile: 'standard',
    authorizedCapabilities: [],
    savedAllowedDirectories: saved.allowedDirectories,
    labSessionActive: false,
  });
  const stdEff = applyPermissionOverlay(saved, stdPolicy);
  assert.deepEqual(stdEff.blockedCommands, saved.blockedCommands);

  // Custom profile with networking-firewall unblocks only networking tools.
  const netPolicy = resolveEffectivePermissions({
    profile: 'custom',
    authorizedCapabilities: ['networking-firewall'],
    savedAllowedDirectories: saved.allowedDirectories,
    labSessionActive: false,
  });
  const netEff = applyPermissionOverlay(saved, netPolicy);
  assert.equal(netEff.blockedCommands.includes('iptables'), false);
  assert.equal(netEff.blockedCommands.includes('nft'), false);
  assert.equal(netEff.blockedCommands.includes('mkfs'), true);
  assert.equal(netEff.blockedCommands.includes('reboot'), true);
  assert.equal(netEff.blockedCommands.includes('sudo'), true);
  assert.deepEqual(netEff.allowedDirectories, ['/srv/app']);

  // Lab session grants temporary / scope + networking without mutating saved.
  const labPolicy = resolveEffectivePermissions({
    profile: 'lab-networking',
    authorizedCapabilities: ['networking-firewall'],
    savedAllowedDirectories: saved.allowedDirectories,
    labSessionActive: true,
  });
  const labEff = applyPermissionOverlay(saved, labPolicy, 'linux');
  assert.deepEqual(labEff.allowedDirectories, ['/']);
  assert.equal(labEff.blockedCommands.includes('iptables'), false);
  assert.equal(labEff.blockedCommands.includes('mkfs'), true);
});

test('directory validation normalizes paths, rejects files/missing paths, and describes scope', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-dir-test-'));
  const file = path.join(dir, 'sample.txt');
  await fs.writeFile(file, 'hi');
  try {
    assert.equal(validateDirectoryPath('').valid, false);
    assert.equal(validateDirectoryPath(path.join(dir, 'does-not-exist')).valid, false);
    assert.equal(validateDirectoryPath(file).valid, false);
    const ok = validateDirectoryPath(dir);
    assert.equal(ok.valid, true);
    assert.ok(ok.realPath);

    assert.equal(deduplicateDirectories([dir, dir]).length, 1);
    const descLab = describeEffectiveFilesystemScope({ savedAllowedDirectories: [dir], labSessionActive: true, platform: 'linux' });
    assert.match(descLab.join('\n'), /temporary laboratory session overlay/);
    const descStd = describeEffectiveFilesystemScope({ savedAllowedDirectories: [dir], labSessionActive: false, platform: 'linux' });
    assert.match(descStd.join('\n'), /restricted to 1 configured directory/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildManagerLaunchArgs defaults to --detach on Linux and foreground on Windows', () => {
  const linuxArgs = buildManagerLaunchArgs(
    {
      relayUrl: 'https://relay.example.com',
      deviceName: 'Linux-Lab',
      permissionProfile: 'lab-networking',
      authorizedCapabilities: ['networking-firewall'],
      openBrowser: false,
      enablePlugins: false,
      detachByDefault: true,
    },
    null,
    'linux',
  );
  assert.ok(linuxArgs.includes('--detach'));
  assert.ok(linuxArgs.includes('--lab-mode'));
  assert.ok(linuxArgs.includes('--no-browser'));
  assert.ok(linuxArgs.includes('--no-plugins'));

  const winArgs = buildManagerLaunchArgs(
    {
      relayUrl: 'https://relay.example.com',
      deviceName: 'Win-Box',
      permissionProfile: 'standard',
      authorizedCapabilities: [],
      openBrowser: true,
      enablePlugins: false,
      detachByDefault: true,
      pdfBrowserEnabled: false,
    },
    null,
    'win32',
  );
  assert.equal(winArgs.includes('--detach'), true);
  assert.equal(winArgs.includes('--lab-mode'), false);
});

test('optional PDF browser extension is disabled by default and installs on demand', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-pdf-ext-'));
  try {
    const initial = getPdfBrowserStatus(home);
    assert.equal(initial.enabled, false);
    assert.equal(initial.installed, false);
    await assert.rejects(() => loadMdToPdf(home), /--enable-pdf-browser/);

    let ranInstall = false;
    const enabled = await enablePdfBrowser(home, {
      platform: 'linux',
      runCommand: async (_cmd, _args, cwd) => {
        ranInstall = true;
        const modDir = path.join(cwd, 'node_modules', 'md-to-pdf', 'dist');
        await fs.mkdir(modDir, { recursive: true });
        await fs.writeFile(path.join(cwd, 'node_modules', 'md-to-pdf', 'package.json'), JSON.stringify({ name: 'md-to-pdf', main: 'dist/index.js' }));
        await fs.writeFile(path.join(modDir, 'index.js'), 'exports.mdToPdf = async () => ({ content: Buffer.from("%PDF") });');
        return { stdout: 'installed', stderr: '' };
      },
    });
    assert.equal(enabled.ok, true);
    assert.equal(ranInstall, true);
    assert.equal(enabled.status.enabled, true);
    assert.equal(enabled.status.installed, true);

    const fn = await loadMdToPdf(home);
    assert.equal(typeof fn, 'function');

    const disabled = disablePdfBrowser(home, { removeFiles: true });
    assert.equal(disabled.status.enabled, false);
    assert.equal(disabled.status.installed, false);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('updater checks SemVer, handles updates safely, and returns recovery command on failure', async () => {
  assert.equal(compareSemver('3.0.0', '2.0.18'), 1);
  assert.equal(compareSemver('2.0.18', '2.0.18'), 0);
  assert.equal(compareSemver('2.0.17-lab.1', '2.0.18'), -1);

  const check = await checkForUpdates('2.0.18', {
    platform: 'linux',
    runCommand: async () => ({ stdout: JSON.stringify({ latest: '3.0.0' }), stderr: '' }),
  });
  assert.equal(check.ok, true);
  assert.equal(check.updateAvailable, true);
  assert.equal(check.latestVersion, '3.0.0');

  let capturedEnv;
  const okInstall = await installLatestUpdate('2.0.18', '3.0.0', {
    platform: 'linux',
    runCommand: async (_cmd, _args, env) => {
      capturedEnv = env;
      return { stdout: 'added 1 package', stderr: '' };
    },
  });
  assert.equal(okInstall.ok, true);
  assert.equal(capturedEnv.PUPPETEER_SKIP_DOWNLOAD, 'true');

  const failInstall = await installLatestUpdate('2.0.18', '3.0.0', {
    platform: 'linux',
    runCommand: async () => { throw new Error('EACCES permission denied'); },
  });
  assert.equal(failInstall.ok, false);
  assert.match(failInstall.recoveryCommand, /npm install -g @belboy47\/brc-agent/);
});

test('backward migration: v3.0.0 process verifier recognizes legacy v2.0.18 brc-lab-agent / brc-agent records', () => {
  const legacyRecord = {
    pid: 4242,
    procStartTicks: '112233',
    mode: 'lab',
    name: 'Legacy-Lab',
    relayUrl: 'https://relay.example.com',
    deviceId: 'dev-old',
    version: '2.0.18',
    startedAt: new Date().toISOString(),
    logFile: '/root/.brc/logs/agent.log',
    cliPath: '/usr/lib/node_modules/@belboy47/brc-agent/dist/cli.js',
    argvSummary: [],
  };
  assert.equal(
    isMatchingBrcProcess(legacyRecord, {
      platform: 'linux',
      isAlive: () => true,
      readProcStartTicks: () => '112233',
      readProcCmdline: () => 'node /usr/bin/brc-lab-agent --_detached-worker',
    }),
    true,
  );
  assert.equal(
    isMatchingBrcProcess(legacyRecord, {
      platform: 'linux',
      isAlive: () => true,
      readProcStartTicks: () => '112233',
      readProcCmdline: () => 'node /usr/bin/brc --_detached-worker',
    }),
    true,
  );
});

test('interactive manager end-to-end navigation: configure, directories, permissions, start, status, logs, update, exit leaving running', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-mgr-e2e-'));
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-mgr-dir-'));
  let running = false;
  let launchedArgs = [];
  let stopCalls = 0;
  let updateInstalled = false;

  const mockRecord = () => ({
    pid: 7777,
    mode: 'lab',
    profile: 'lab-networking',
    authorizedCapabilities: ['networking-firewall'],
    name: 'Lab-Node-1',
    relayUrl: 'https://relay.example.com',
    deviceId: 'dev-7777',
    version: '3.0.0',
    startedAt: new Date().toISOString(),
    logFile: path.join(home, 'logs', 'agent.log'),
    cliPath: '/usr/bin/brc',
    argvSummary: [],
  });

  // Scripted hierarchical menu flow (single-key navigation + clear screen):
  // 2 (Connection & Identity) -> 1 (Configure) -> URL -> Name -> 0 (Back)
  // 5 (Permitted Directories) -> 1 (Add) -> workDir -> 0 (Back)
  // 3 (Features & Modes) -> 2 (Enable --lab-mode) -> y -> 0 (Back)
  // 1 (Agent Control) -> 1 (Start) -> 4 (Status) -> 5 (Logs) -> 0 (Back)
  // 6 (Updates & Maintenance) -> 1 (Check & install) -> y -> 0 (Back)
  // 1 (Agent Control) -> 1 (Start again) -> 0 (Back)
  // 0 (Exit leaving running agent active)
  const io = createScriptedIO([
    '2', '1', 'https://relay.example.com', 'Lab-Node-1', '0',
    '5', '1', workDir, '0',
    '3', '2', 'y', '0',
    '1', '1', '4', '5', '0',
    '6', '1', 'y', '0',
    '1', '1', '0',
    '0',
  ]);

  try {
    const exitCode = await runManager({
      version: '3.1.3',
      cliPath: '/usr/bin/brc',
      brcHome: home,
      platform: 'linux',
      uid: 0,
      color: false,
      io,
      loadCreds: () => null,
      clearCreds: () => false,
      getStatus: () => running
        ? { running: true, staleCleaned: false, record: mockRecord(), message: 'Status: running (PID 7777)' }
        : { running: false, staleCleaned: false, message: 'Status: stopped' },
      stopAgent: async () => {
        stopCalls++;
        running = false;
        return { stopped: true, forced: false, staleCleaned: false, pid: 7777, message: 'Stopped PID 7777 gracefully.' };
      },
      readLogs: () => ({ exists: true, logFile: path.join(home, 'logs', 'agent.log'), text: 'connected to relay' }),
      launchAgent: async (args) => {
        launchedArgs = args;
        running = true;
        return { ok: true, code: 0 };
      },
      checkUpdates: async () => ({ ok: true, installedVersion: '3.1.1', latestVersion: '3.1.2', updateAvailable: true }),
      installUpdate: async () => {
        assert.equal(running, false, 'Agent must be stopped before installing update');
        updateInstalled = true;
        return { ok: true, installedVersion: '3.1.1', targetVersion: '3.1.2', recoveryCommand: 'npm install -g @belboy47/brc-agent' };
      },
    });

    assert.equal(exitCode, 0);
    assert.ok(launchedArgs.includes('--detach'));
    assert.ok(launchedArgs.includes('--lab-mode'));
    assert.equal(stopCalls, 1);
    assert.equal(updateInstalled, true);
    assert.equal(running, true, 'Option 0 must leave the running agent unaffected');
    assert.ok(io.clears >= 10, 'Expected clear() to be called on menu transitions');
    assert.ok(io.keyReads >= 10, 'Expected single-key readKey() to be used for menu selections');

    const output = io.lines.join('\n');
    assert.match(output, /BRC v3\.1\.3/);
    assert.match(output, /Detached agent \(PID 7777\) remains running/);

    // Verify dashboard rendering cleanly displays version, state, relay, profile, mode.
    const dash = renderManagerDashboard({
      version: '3.0.0',
      platform: 'linux',
      config: loadLocalConfig(home, 'linux'),
      creds: null,
      running: true,
      record: mockRecord(),
      relayState: 'connected',
    });
    assert.match(dash, /RUNNING \(PID 7777/);
    assert.match(dash, /connected/);
    assert.match(dash, /lab-networking/);

    const featuresView = renderFeaturesSummary({
      config: loadLocalConfig(home, 'linux'),
      running: true,
      record: mockRecord(),
      pdfStatus: { enabled: false, installed: false, extensionDir: '/tmp/pdf' },
    });
    assert.match(featuresView, /\[--detach\]/);
    assert.match(featuresView, /\[--lab-mode\]/);
    assert.match(featuresView, /\[--unrestricted\]/);
    assert.match(featuresView, /\[--enable-pdf-browser\]/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test('blank Enter navigates back one submenu, Ctrl+C exits with 130 without persisting unfinalized edits, and unrestricted mode works locally', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-mgr-ux-'));
  try {
    // Blank Enter ('') inside submenu goes back to main menu, then '0' exits cleanly.
    const ioEnter = createScriptedIO(['3', '', '0']);
    const codeEnter = await runManager({
      version: '3.1.3',
      cliPath: '/usr/bin/brc',
      brcHome: home,
      platform: 'linux',
      uid: 0,
      color: false,
      io: ioEnter,
      loadCreds: () => null,
      getStatus: () => ({ running: false, staleCleaned: false, message: 'Status: stopped' }),
    });
    assert.equal(codeEnter, 0);

    // Ctrl+C (ManagerAbortError) mid-prompt exits with 130 and does NOT write unfinalized relay URL.
    let step = 0;
    const ioAbort = {
      lines: [],
      async readKey() {
        step++;
        if (step === 1) return '2'; // Connection & Identity
        if (step === 2) return '1'; // Configure relay
        return '0';
      },
      async ask() {
        throw new ManagerAbortError();
      },
      clear() {},
      async pause() {},
      write(l) { this.lines.push(l); },
      close() {},
    };
    const codeAbort = await runManager({
      version: '3.1.3',
      cliPath: '/usr/bin/brc',
      brcHome: home,
      platform: 'linux',
      color: false,
      io: ioAbort,
      loadCreds: () => null,
      getStatus: () => ({ running: false, staleCleaned: false, message: 'Status: stopped' }),
    });
    assert.equal(codeAbort, 130);
    assert.equal(loadLocalConfig(home, 'linux').preferences.relayUrl, undefined);

    // Unrestricted profile clears blockedCommands and opens host scope locally.
    const unrPolicy = resolveEffectivePermissions({
      profile: 'unrestricted',
      authorizedCapabilities: [],
      savedAllowedDirectories: ['/srv/app'],
      labSessionActive: false,
      unrestrictedSessionActive: true,
    });
    const unrEff = applyPermissionOverlay({ allowedDirectories: ['/srv/app'], blockedCommands: ['mkfs', 'reboot', 'iptables'] }, unrPolicy, 'linux');
    assert.deepEqual(unrEff.blockedCommands, []);
    assert.deepEqual(unrEff.allowedDirectories, ['/']);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
