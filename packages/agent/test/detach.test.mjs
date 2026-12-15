import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const build = process.env.BRC_TEST_AGENT_BUILD || '../dist';
const {
  DETACH_WORKER_FLAG,
  getDetachPaths,
  getInstanceLockPath,
  acquireInstanceLock,
  inspectInstanceLock,
  redactSecrets,
  parseLinuxStatStartTicks,
  isMatchingBrcProcess,
  validateDetachLaunch,
  buildDetachedChildArgs,
  createDetachHandoff,
  consumeDetachHandoff,
  registerDetachedProcess,
  inspectDetachedInstance,
  getDetachedStatus,
  stopDetachedAgent,
  readDetachedLogs,
} = await import(new URL(build + '/runtime/detach.js', import.meta.url));

test('validateDetachLaunch supports Linux, Windows, macOS and rejects incompatible flags', () => {
  assert.doesNotThrow(() => validateDetachLaunch(['--detach'], 'linux'));
  assert.doesNotThrow(() => validateDetachLaunch(['--detach', '--lab-mode'], 'linux'));
  assert.doesNotThrow(() => validateDetachLaunch(['--detach'], 'win32'));
  assert.doesNotThrow(() => validateDetachLaunch(['--detach'], 'darwin'));
  assert.throws(() => validateDetachLaunch(['--detach'], 'aix'), /not supported/);
  for (const bad of ['--install-service', '--uninstall-service', '--logout', '--status', '--stop', '--logs', '--add-plugin']) {
    assert.throws(() => validateDetachLaunch(['--detach', bad], 'linux'), `Expected ${bad} to be rejected`);
  }
});

test('buildDetachedChildArgs preserves options and never includes --token', () => {
  const { childArgs, argvSummary } = buildDetachedChildArgs(
    '/opt/brc/dist/cli.js',
    ['--relay', 'https://relay.example.com', '--token', 'super-secret-token', '--device-id', 'dev-1', '--name', 'lab-01', '--lab-mode', '--no-plugins', '--debug'],
    { relayUrl: 'https://relay.example.com', name: 'lab-01', deviceId: 'dev-1', labMode: true },
  );
  assert.ok(childArgs.includes(DETACH_WORKER_FLAG));
  assert.ok(childArgs.includes('--lab-mode'));
  assert.ok(childArgs.includes('--no-plugins'));
  assert.ok(childArgs.includes('--debug'));
  assert.equal(childArgs.includes('--token'), false);
  assert.equal(childArgs.includes('super-secret-token'), false);
  assert.equal(argvSummary.includes(DETACH_WORKER_FLAG), false);
});

test('redactSecrets masks tokens, bearer headers, and env secrets', () => {
  const raw = 'Authorization: Bearer abc.def.ghi --token tok_123 BRC_TOKEN=xyz987 {"deviceToken":"secret-val"}';
  const clean = redactSecrets(raw);
  assert.equal(clean.includes('abc.def.ghi'), false);
  assert.equal(clean.includes('tok_123'), false);
  assert.equal(clean.includes('xyz987'), false);
  assert.equal(clean.includes('secret-val'), false);
  assert.match(clean, /\[REDACTED\]/);
});

test('one-time detach handoff validates nonce, mode, freshness, and rejects replay', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-detach-handoff-'));
  const paths = getDetachPaths(home);
  try {
    const h1 = createDetachHandoff('lab', paths);
    assert.doesNotThrow(() => consumeDetachHandoff('lab', h1.nonce, paths));
    // Replay must fail because the handoff file is deleted on first read.
    assert.throws(() => consumeDetachHandoff('lab', h1.nonce, paths), /missing local authorization handoff/);

    const h2 = createDetachHandoff('standard', paths);
    assert.throws(() => consumeDetachHandoff('lab', h2.nonce, paths), /execution mode mismatch/);

    const h3 = createDetachHandoff('lab', paths);
    assert.throws(() => consumeDetachHandoff('lab', 'wrong-nonce-value-000000', paths), /nonce mismatch/);

    const h4 = createDetachHandoff('lab', paths);
    assert.throws(() => consumeDetachHandoff('lab', h4.nonce, paths, h4.createdAt + 60_000), /expired/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('parseLinuxStatStartTicks and isMatchingBrcProcess protect against recycled PIDs', () => {
  const sampleStat = '12345 (node) S 1 12345 12345 0 -1 4194304 100 0 0 0 10 2 0 0 20 0 7 0 987654321 123456 500 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0';
  assert.equal(parseLinuxStatStartTicks(sampleStat), '987654321');

  const record = {
    pid: 12345,
    procStartTicks: '987654321',
    mode: 'lab',
    name: 'lab-01',
    relayUrl: 'https://relay.example.com',
    deviceId: 'dev-1',
    version: '2.0.18',
    startedAt: new Date().toISOString(),
    logFile: '/tmp/agent.log',
    cliPath: '/usr/lib/node_modules/@belboy47/brc-agent/dist/cli.js',
    argvSummary: [],
  };

  assert.equal(
    isMatchingBrcProcess(record, {
      platform: 'linux',
      isAlive: () => true,
      readProcStartTicks: () => '987654321',
      readProcCmdline: () => 'node /usr/lib/node_modules/@belboy47/brc-agent/dist/cli.js --_detached-worker',
    }),
    true,
  );

  // Recycled PID with different start ticks must NOT match.
  assert.equal(
    isMatchingBrcProcess(record, {
      platform: 'linux',
      isAlive: () => true,
      readProcStartTicks: () => '999999999',
      readProcCmdline: () => 'node /usr/lib/node_modules/@belboy47/brc-agent/dist/cli.js --_detached-worker',
    }),
    false,
  );

  // Unrelated process command line must NOT match.
  assert.equal(
    isMatchingBrcProcess(record, {
      platform: 'linux',
      isAlive: () => true,
      readProcStartTicks: () => '987654321',
      readProcCmdline: () => '/usr/sbin/sshd -D',
    }),
    false,
  );
});

test('stale record cleanup, status, logs, and graceful/forced stop work cleanly', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-detach-lifecycle-'));
  const paths = getDetachPaths(home);
  try {
    // Initially stopped, no logs.
    assert.equal(getDetachedStatus(paths).running, false);
    assert.equal(readDetachedLogs(20, paths).exists, false);

    // Write a stale record for a non-existent PID.
    await fs.mkdir(paths.runDir, { recursive: true });
    await fs.writeFile(paths.stateFile, JSON.stringify({
      pid: 999999,
      mode: 'standard',
      name: 'stale-node',
      relayUrl: 'https://relay.example.com',
      deviceId: 'dev-stale',
      version: '2.0.18',
      startedAt: new Date().toISOString(),
      logFile: paths.logFile,
      cliPath: '/tmp/cli.js',
      argvSummary: [],
    }));

    const st = getDetachedStatus(paths, { isAlive: () => false });
    assert.equal(st.running, false);
    assert.equal(st.staleCleaned, true);
    assert.equal(inspectDetachedInstance(paths, { isAlive: () => false }).state, 'none');

    // Logs redact secrets.
    await fs.mkdir(paths.logsDir, { recursive: true });
    await fs.writeFile(paths.logFile, 'line1\nconnected with Bearer secret_token_abc\nline3\n');
    const logs = readDetachedLogs(2, paths);
    assert.equal(logs.exists, true);
    assert.equal(logs.text.includes('secret_token_abc'), false);
    assert.match(logs.text, /\[REDACTED\]/);

    // Simulated graceful stop sends SIGTERM and cleans up state file.
    let alive = true;
    const signals = [];
    registerDetachedProcess(
      {
        mode: 'lab',
        name: 'lab-01',
        relayUrl: 'https://relay.example.com',
        deviceId: 'dev-1',
        version: '2.0.18',
        cliPath: '/tmp/cli.js',
        argvSummary: [],
      },
      paths,
    );
    const stopRes = await stopDetachedAgent(paths, {
      graceMs: 300,
      pollMs: 25,
      inspector: {
        platform: 'linux',
        isAlive: () => alive,
        readProcCmdline: () => 'node /tmp/cli.js --_detached-worker',
        sendSignal: (_pid, sig) => {
          signals.push(sig);
          if (sig === 'SIGTERM') alive = false;
        },
      },
    });
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.forced, false);
    assert.deepEqual(signals, ['SIGTERM']);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('real subprocess stop lifecycle terminates only the registered process and cleans state', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-detach-real-'));
  const paths = getDetachPaths(home);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
  });
  try {
    await fs.mkdir(paths.runDir, { recursive: true });
    await fs.writeFile(paths.stateFile, JSON.stringify({
      pid: child.pid,
      mode: 'standard',
      name: 'real-test',
      relayUrl: 'https://relay.example.com',
      deviceId: 'dev-real',
      version: '2.0.18',
      startedAt: new Date().toISOString(),
      logFile: paths.logFile,
      cliPath: process.execPath,
      argvSummary: [],
    }));
    const statusBefore = getDetachedStatus(paths, { platform: 'win32' });
    assert.equal(statusBefore.running, true);
    assert.equal(statusBefore.record?.pid, child.pid);

    const stopRes = await stopDetachedAgent(paths, { graceMs: 2000, pollMs: 50, inspector: { platform: 'win32' } });
    assert.equal(stopRes.stopped, true);
    assert.equal(getDetachedStatus(paths, { platform: 'win32' }).running, false);
  } finally {
    try { child.kill('SIGKILL'); } catch { /* already stopped */ }
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('single-instance lock prevents duplicate BRC agents and cleans stale locks', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brc-lock-'));
  const paths = getDetachPaths(home);
  try {
    // Seed a live lock owned by another PID.
    await fs.mkdir(paths.runDir, { recursive: true });
    const lockFile = getInstanceLockPath('dev-dup', paths);
    await fs.writeFile(lockFile, JSON.stringify({
      pid: 999999,
      deviceId: 'dev-dup',
      name: 'pc',
      mode: 'standard',
      detached: true,
      procStartTicks: '42',
      startedAt: new Date().toISOString(),
      cliPath: '/usr/lib/node_modules/@belboy47/brc-agent/dist/cli.js',
    }));

    const liveInspector = {
      platform: 'linux',
      isAlive: (pid) => pid === 999999 || pid === process.pid,
      readProcStartTicks: (pid) => (pid === 999999 ? '42' : '100'),
      readProcCmdline: () => 'node /usr/lib/node_modules/@belboy47/brc-agent/dist/cli.js --_detached-worker',
    };
    const blocked = acquireInstanceLock({
      deviceId: 'dev-dup',
      name: 'pc',
      mode: 'standard',
      detached: false,
      paths,
      inspector: liveInspector,
    });
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.owner?.pid, 999999);

    // Once the previous PID dies, acquiring cleans the stale lock and succeeds.
    const deadInspector = {
      platform: 'linux',
      isAlive: (pid) => pid === process.pid,
      readProcStartTicks: () => '100',
      readProcCmdline: () => 'node /usr/lib/node_modules/@belboy47/brc-agent/dist/cli.js',
    };
    const acquired = acquireInstanceLock({
      deviceId: 'dev-dup',
      name: 'pc',
      mode: 'standard',
      detached: false,
      paths,
      inspector: deadInspector,
    });
    assert.equal(acquired.acquired, true);
    assert.equal(acquired.owner?.pid, process.pid);
    assert.equal(inspectInstanceLock('dev-dup', paths, deadInspector).active, true);

    acquired.release?.();
    assert.equal(inspectInstanceLock('dev-dup', paths, deadInspector).active, false);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
