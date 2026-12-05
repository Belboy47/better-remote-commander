/**
 * Optional on-demand PDF browser extension (`md-to-pdf` / Puppeteer).
 *
 * Keeps default `npm install -g @belboy47/brc-agent` fast and free of Chromium downloads.
 * Operators can explicitly enable or disable Markdown-to-PDF rendering via:
 *   - CLI: `brc --enable-pdf-browser` / `brc --disable-pdf-browser`
 *   - Interactive manager: Features & Modes
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { loadLocalConfig, updateLocalConfig } from './manager-config.js';

const execFileAsync = promisify(execFile);

export interface PdfBrowserStatus {
  enabled: boolean;
  installed: boolean;
  extensionDir: string;
  modulePath?: string;
}

export interface PdfBrowserDeps {
  runCommand?: (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<{ stdout: string; stderr: string }>;
  platform?: NodeJS.Platform;
}

export function getPdfExtensionDir(brcHome?: string): string {
  const homeDir = brcHome ?? process.env.BRC_HOME ?? path.join(os.homedir(), '.brc');
  return path.join(homeDir, 'extensions', 'pdf-browser');
}

function findInstalledMdToPdf(extDir: string): string | undefined {
  const candidate = path.join(extDir, 'node_modules', 'md-to-pdf', 'dist', 'index.js');
  if (fs.existsSync(candidate)) return candidate;
  const pkgJson = path.join(extDir, 'node_modules', 'md-to-pdf', 'package.json');
  if (fs.existsSync(pkgJson)) return path.join(extDir, 'node_modules', 'md-to-pdf');
  return undefined;
}

export function getPdfBrowserStatus(brcHome?: string): PdfBrowserStatus {
  const cfg = loadLocalConfig(brcHome);
  const extensionDir = getPdfExtensionDir(brcHome);
  const modulePath = findInstalledMdToPdf(extensionDir);
  return {
    enabled: cfg.preferences.pdfBrowserEnabled,
    installed: Boolean(modulePath),
    extensionDir,
    modulePath,
  };
}

async function defaultRun(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  const isWin = process.platform === 'win32';
  const file = isWin ? (process.env.ComSpec || 'cmd.exe') : cmd;
  const finalArgs = isWin ? ['/d', '/s', '/c', [cmd, ...args].join(' ')] : args;
  const res = await execFileAsync(file, finalArgs, {
    cwd,
    env,
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

export async function enablePdfBrowser(
  brcHome?: string,
  deps: PdfBrowserDeps = {},
): Promise<{ ok: boolean; status: PdfBrowserStatus; message: string }> {
  const plat = deps.platform ?? process.platform;
  const run = deps.runCommand ?? defaultRun;
  const extDir = getPdfExtensionDir(brcHome);

  fs.mkdirSync(extDir, { recursive: true, mode: 0o700 });
  if (plat !== 'win32') {
    try { fs.chmodSync(extDir, 0o700); } catch { /* best effort */ }
  }
  const pkgPath = path.join(extDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'brc-pdf-browser-ext', private: true }, null, 2) + '\n', { mode: 0o600 });
  }

  const npmBin = plat === 'win32' ? 'npm.cmd' : 'npm';
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PUPPETEER_SKIP_DOWNLOAD;

  try {
    if (!findInstalledMdToPdf(extDir)) {
      await run(npmBin, ['install', '--no-audit', '--no-fund', 'md-to-pdf@^5.2.5'], extDir, env);
    }
    updateLocalConfig(({ preferences }) => {
      preferences.pdfBrowserEnabled = true;
    }, brcHome, plat);
    const status = getPdfBrowserStatus(brcHome);
    return {
      ok: true,
      status,
      message: `PDF browser extension enabled (${extDir}).`,
    };
  } catch (err) {
    return {
      ok: false,
      status: getPdfBrowserStatus(brcHome),
      message: `Failed to install PDF browser extension: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function disablePdfBrowser(
  brcHome?: string,
  opts: { removeFiles?: boolean; platform?: NodeJS.Platform } = {},
): { ok: boolean; status: PdfBrowserStatus; message: string } {
  const plat = opts.platform ?? process.platform;
  updateLocalConfig(({ preferences }) => {
    preferences.pdfBrowserEnabled = false;
  }, brcHome, plat);
  const extDir = getPdfExtensionDir(brcHome);
  if (opts.removeFiles && fs.existsSync(extDir)) {
    fs.rmSync(extDir, { recursive: true, force: true });
  }
  const status = getPdfBrowserStatus(brcHome);
  return {
    ok: true,
    status,
    message: opts.removeFiles
      ? 'PDF browser extension disabled and cached files removed.'
      : 'PDF browser extension disabled.',
  };
}

export async function loadMdToPdf(brcHome?: string): Promise<(input: { content: string }, options?: any) => Promise<{ content: Buffer }>> {
  const status = getPdfBrowserStatus(brcHome);
  if (!status.enabled) {
    throw new Error(
      'Markdown-to-PDF rendering (write_pdf) requires the optional PDF browser extension, which is currently disabled. '
      + 'Enable it locally with `brc --enable-pdf-browser` or via the BRC manager (Features & Modes).',
    );
  }
  if (!status.installed) {
    throw new Error(
      'The optional PDF browser extension is enabled in config but not installed on disk. '
      + 'Run `brc --enable-pdf-browser` locally to install it.',
    );
  }
  const req = createRequire(path.join(status.extensionDir, 'package.json'));
  const mod = req('md-to-pdf') as { mdToPdf?: (input: { content: string }, options?: any) => Promise<{ content: Buffer }> };
  if (typeof mod?.mdToPdf !== 'function') {
    throw new Error('Installed md-to-pdf extension did not export mdToPdf.');
  }
  return mod.mdToPdf;
}
