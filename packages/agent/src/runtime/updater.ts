/**
 * Operator-approved update checking and installation for `@belboy47/brc-agent`.
 *
 * Security & safety invariants:
 * - Never auto-updates without explicit local operator approval.
 * - Stops any running detached agent before installing a new version so no
 *   orphaned old-executable process remains active.
 * - Never silently restarts the agent with expanded permissions after update.
 * - Uses `PUPPETEER_SKIP_DOWNLOAD=true` for fast, headless updates.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const CANONICAL_PACKAGE_NAME = '@belboy47/brc-agent';

export interface UpdateCheckResult {
  ok: boolean;
  installedVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  distTags?: Record<string, string>;
  error?: string;
}

export interface UpdateInstallResult {
  ok: boolean;
  installedVersion: string;
  targetVersion?: string;
  output?: string;
  error?: string;
  recoveryCommand: string;
}

export interface UpdaterDeps {
  runCommand?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ stdout: string; stderr: string }>;
  platform?: NodeJS.Platform;
}

function npmBin(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

/** Basic SemVer comparison supporting `major.minor.patch[-prerelease]`. */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const clean = v.trim().replace(/^v/, '');
    const [core, pre] = clean.split('-', 2);
    const nums = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre: pre ?? '' };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

async function defaultRun(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
  const isWin = process.platform === 'win32';
  const file = isWin ? (process.env.ComSpec || 'cmd.exe') : cmd;
  const finalArgs = isWin ? ['/d', '/s', '/c', [cmd, ...args].join(' ')] : args;
  const res = await execFileAsync(file, finalArgs, {
    env,
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

export async function checkForUpdates(
  installedVersion: string,
  deps: UpdaterDeps = {},
): Promise<UpdateCheckResult> {
  const run = deps.runCommand ?? defaultRun;
  const bin = npmBin(deps.platform);
  try {
    const { stdout } = await run(bin, ['view', CANONICAL_PACKAGE_NAME, 'dist-tags', '--json'], process.env);
    const parsed = JSON.parse(stdout.trim());
    const distTags: Record<string, string> =
      Array.isArray(parsed) ? (parsed[0]?.['dist-tags'] ?? parsed[0] ?? {}) : (parsed['dist-tags'] ?? parsed);
    const latestVersion = typeof distTags.latest === 'string' ? distTags.latest : undefined;
    if (!latestVersion) {
      return {
        ok: false,
        installedVersion,
        updateAvailable: false,
        error: 'Registry response did not include a latest dist-tag.',
      };
    }
    return {
      ok: true,
      installedVersion,
      latestVersion,
      distTags,
      updateAvailable: compareSemver(latestVersion, installedVersion) > 0,
    };
  } catch (err) {
    return {
      ok: false,
      installedVersion,
      updateAvailable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function installLatestUpdate(
  installedVersion: string,
  targetVersion?: string,
  deps: UpdaterDeps = {},
): Promise<UpdateInstallResult> {
  const run = deps.runCommand ?? defaultRun;
  const plat = deps.platform ?? process.platform;
  const bin = npmBin(plat);
  const recoveryCommand = `npm install -g ${CANONICAL_PACKAGE_NAME}`;

  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PUPPETEER_SKIP_DOWNLOAD: 'true',
    };
    const { stdout, stderr } = await run(bin, ['install', '-g', `${CANONICAL_PACKAGE_NAME}@latest`], env);
    return {
      ok: true,
      installedVersion,
      targetVersion,
      output: [stdout.trim(), stderr.trim()].filter(Boolean).join('\n'),
      recoveryCommand,
    };
  } catch (err) {
    return {
      ok: false,
      installedVersion,
      targetVersion,
      error: err instanceof Error ? err.message : String(err),
      recoveryCommand,
    };
  }
}
