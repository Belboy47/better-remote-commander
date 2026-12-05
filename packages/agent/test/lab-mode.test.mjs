import { test } from 'node:test';
import assert from 'node:assert/strict';

const build = process.env.BRC_TEST_AGENT_BUILD || '../dist';
const {
  LAB_NETWORKING_COMMANDS,
  isLabNetworkingCommand,
  validateLabLaunch,
  labSessionConfig,
  getLabPolicySummary,
} = await import(new URL(build + '/runtime/lab-mode.js', import.meta.url));
const { consoleBanner, connectionPanel } = await import(new URL(build + '/terminal-ui.js', import.meta.url));

test('standard launches are unchanged', () => {
  assert.doesNotThrow(() => validateLabLaunch([], 'win32', undefined, false));
});

test('lab mode requires Linux root or Windows Administrator and an interactive launch (except verified detached worker)', () => {
  assert.doesNotThrow(() => validateLabLaunch(['--lab-mode'], 'linux', 0, true));
  assert.doesNotThrow(() => validateLabLaunch(['--lab-mode', '--detach'], 'linux', 0, true));
  assert.doesNotThrow(() => validateLabLaunch(['--lab-mode', '--non-interactive'], 'linux', 0, false, { detachedWorker: true }));
  assert.doesNotThrow(() => validateLabLaunch(['--lab-mode'], 'win32', undefined, true, { isAdmin: true }));
  assert.doesNotThrow(() => validateLabLaunch(['--lab-mode', '--detach'], 'win32', undefined, true, { isAdmin: true }));
  assert.throws(() => validateLabLaunch(['--lab-mode'], 'linux', 1000, true), /root/);
  assert.throws(() => validateLabLaunch(['--lab-mode'], 'win32', undefined, true, { isAdmin: false }), /Administrator/);
  assert.throws(() => validateLabLaunch(['--lab-mode'], 'darwin', 0, true), /Linux.*Windows/);
  assert.throws(() => validateLabLaunch(['--lab-mode'], 'linux', 0, false), /interactive/);
  assert.throws(() => validateLabLaunch(['--lab-mode', '--non-interactive'], 'linux', 0, true), /interactive/);
});

test('lab mode is incompatible with persistent settings, lifecycle queries, or unattended launch', () => {
  for (const flag of [
    '--allow-dir', '--install-service', '--uninstall-service', '--logout', '--forget-relay',
    '--non-interactive', '--auto-connect', '--add-plugin', '--status', '--stop', '--logs',
  ]) {
    assert.throws(() => validateLabLaunch(['--lab-mode', flag], 'linux', 0, true), `Expected ${flag} to be rejected`);
  }
});

test('lab mode authorizes required Linux networking/firewall tools while preserving unrelated blocked commands', () => {
  const required = [
    'iptables', 'ip6tables', 'iptables-save', 'iptables-restore',
    'ip6tables-save', 'ip6tables-restore', 'nft', 'ufw', 'firewalld',
    'firewall-cmd', 'ip', 'tc', 'wg', 'wg-quick', 'iperf3', 'tcpdump', 'ping', 'mtr', 'ss',
  ];
  for (const cmd of required) {
    assert.equal(isLabNetworkingCommand(cmd, 'linux'), true, `Expected ${cmd} to be authorized in Linux lab mode`);
  }
  assert.equal(isLabNetworkingCommand('netsh', 'win32'), true);
  assert.equal(isLabNetworkingCommand('ipconfig', 'win32'), true);

  const saved = {
    allowedDirectories: ['/tmp/lab'],
    blockedCommands: [
      'mkfs', 'format', 'mount', 'fdisk', 'dd', 'sudo', 'su', 'passwd',
      'shutdown', 'reboot', 'poweroff', 'visudo',
      'iptables', 'ip6tables', 'firewall', 'nft', 'ufw', 'firewall-cmd', 'ip', 'tc',
    ],
    defaultShell: '/bin/bash',
  };

  // Standard mode keeps everything blocked.
  const standard = labSessionConfig(saved, false, 'linux');
  assert.deepEqual(standard.allowedDirectories, ['/tmp/lab']);
  assert.deepEqual(standard.blockedCommands, saved.blockedCommands);

  // Lab mode unblocks only authorized networking commands and keeps unrelated protections intact.
  const lab = labSessionConfig(saved, true, 'linux');
  assert.deepEqual(lab.allowedDirectories, ['/']);
  for (const netCmd of ['iptables', 'ip6tables', 'firewall', 'nft', 'ufw', 'firewall-cmd', 'ip', 'tc']) {
    assert.equal(lab.blockedCommands.includes(netCmd), false, `Expected ${netCmd} to be unblocked in lab mode`);
  }
  for (const dangerous of ['mkfs', 'format', 'mount', 'fdisk', 'dd', 'sudo', 'su', 'passwd', 'shutdown', 'reboot', 'poweroff', 'visudo']) {
    assert.equal(lab.blockedCommands.includes(dangerous), true, `Expected ${dangerous} to remain blocked in lab mode`);
  }

  // Original saved object is never mutated.
  assert.deepEqual(saved.allowedDirectories, ['/tmp/lab']);
  assert.equal(saved.blockedCommands.includes('iptables'), true);

    const summary = getLabPolicySummary(true, 'linux');
    assert.equal(summary.enabled, true);
    assert.equal(summary.networkingAuthorized, true);
    assert.ok(summary.authorizedNetworkingCommands.length >= LAB_NETWORKING_COMMANDS.length);
    assert.equal(getLabPolicySummary(false, 'linux').networkingAuthorized, false);
});

test('active mode is visible in both console views', () => {
  const info = { name: 'Lab', relay: 'https://lab.invalid', deviceId: 'device', version: '2', coreVersion: '1', tools: 10, mode: 'lab' };
  assert.match(consoleBanner(info, 90, false), /LAB \(temporary \/ scope \+ authorized networking\)/);
  assert.match(connectionPanel({ online: true, connecting: false, inFlight: 0 }, info, false), /LAB \(temporary \/ scope \+ authorized networking\)/);
  assert.match(consoleBanner({ ...info, mode: 'standard' }, 90, false), /STANDARD/);
});

test('live config manager and remote set_config_value block remote privilege elevation', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-lab-mode-test-'));
  process.env.BRC_HOME = home;
  const file = path.join(home, 'config.json');
  const saved = { allowedDirectories: [path.join(home, 'workspace')], blockedCommands: ['reboot', 'mkfs', 'iptables', 'firewall'] };
  await fs.writeFile(file, JSON.stringify(saved));
  const { configManager } = await import(new URL(build + '/core/config-manager.js', import.meta.url));
  const { getConfig, setConfigValue } = await import(new URL(build + '/core/tools/config.js', import.meta.url));
  const { commandManager } = await import(new URL(build + '/core/command-manager.js', import.meta.url));
  try {
    assert.equal(configManager.getExecutionMode(), 'standard');
    assert.deepEqual((await configManager.getConfig()).allowedDirectories, saved.allowedDirectories);

    // Standard mode enforces default/saved firewall blocklist.
    assert.equal(await commandManager.validateCommand('iptables -L -n'), false);
    assert.equal(await commandManager.validateCommand('mkfs.ext4 /dev/sda1'), true); // base command is mkfs.ext4
    assert.equal(await commandManager.validateCommand('mkfs /dev/sda1'), false);

    // Remote agent cannot elevate privileges by clearing blockedCommands, widening allowedDirectories, or toggling executionMode.
    const r1 = await setConfigValue({ key: 'blockedCommands', value: [] });
    assert.equal(r1.isError, true);
    const r2 = await setConfigValue({ key: 'allowedDirectories', value: ['/'] });
    assert.equal(r2.isError, true);
    const r3 = await setConfigValue({ key: 'executionMode', value: 'lab' });
    assert.equal(r3.isError, true);

    const cfgResp = await getConfig();
    assert.equal(cfgResp.structuredContent.config.executionMode, 'standard');
    assert.equal(cfgResp.structuredContent.config.labCapabilities.enabled, false);
    const blockedEntry = cfgResp.structuredContent.entries.find((e) => e.key === 'blockedCommands');
    const dirEntry = cfgResp.structuredContent.entries.find((e) => e.key === 'allowedDirectories');
    assert.equal(blockedEntry?.editable, false);
    assert.equal(dirEntry?.editable, false);

    if (process.platform !== 'linux' || process.getuid?.() !== 0) {
      assert.throws(() => configManager.enableLabSession(), /root|Administrator/);
      return;
    }

    configManager.enableLabSession();
    assert.equal(configManager.getExecutionMode(), 'lab');
    assert.deepEqual(await configManager.getValue('allowedDirectories'), ['/']);
    assert.equal(await commandManager.validateCommand('iptables -A INPUT -p tcp --dport 443 -j ACCEPT'), true);
    assert.equal(await commandManager.validateCommand('reboot'), false);
    assert.equal(await commandManager.validateCommand('mkfs /dev/sda1'), false);

    await configManager.setValue('fileReadLineLimit', 123);
    const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(persisted.allowedDirectories, saved.allowedDirectories);
    assert.deepEqual(persisted.blockedCommands, saved.blockedCommands);
    assert.equal(persisted.executionMode, undefined);
  } finally {
    await configManager.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});
