/**
 * Local permitted-directory validation and management.
 *
 * Security invariants:
 * - Only invoked by local CLI flags or the local interactive manager.
 * - Validates existence, directory type, normalization, and symlink targets.
 * - Clearly distinguishes BRC's application-level directory allowlist from OS file permissions.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DirectoryValidationResult {
  valid: boolean;
  input: string;
  normalizedPath?: string;
  realPath?: string;
  isSymlink?: boolean;
  error?: string;
}

export function expandTilde(rawPath: string, homeDir = os.homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function validateDirectoryPath(rawPath: string, homeDir = os.homedir()): DirectoryValidationResult {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { valid: false, input: rawPath, error: 'Directory path cannot be empty.' };
  }
  if (/[\x00\r\n]/.test(trimmed)) {
    return { valid: false, input: rawPath, error: 'Directory path contains invalid control characters.' };
  }

  const expanded = expandTilde(trimmed, homeDir);
  const normalizedPath = path.resolve(expanded);

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(normalizedPath);
  } catch {
    return {
      valid: false,
      input: rawPath,
      normalizedPath,
      error: `Path does not exist or is not accessible: ${normalizedPath}`,
    };
  }

  let realPath = normalizedPath;
  let isSymlink = lstat.isSymbolicLink();
  try {
    realPath = fs.realpathSync(normalizedPath);
    if (realPath !== normalizedPath) isSymlink = true;
  } catch {
    return {
      valid: false,
      input: rawPath,
      normalizedPath,
      error: `Could not resolve real path for: ${normalizedPath}`,
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return {
      valid: false,
      input: rawPath,
      normalizedPath,
      realPath,
      error: `Target path is not accessible: ${realPath}`,
    };
  }

  if (!stat.isDirectory()) {
    return {
      valid: false,
      input: rawPath,
      normalizedPath,
      realPath,
      error: `Path is not a directory: ${realPath}`,
    };
  }

  return {
    valid: true,
    input: rawPath,
    normalizedPath,
    realPath,
    isSymlink,
  };
}

export function deduplicateDirectories(dirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const caseInsensitive = process.platform === 'win32';
  for (const d of dirs) {
    if (typeof d !== 'string' || !d.trim()) continue;
    const norm = path.resolve(d.trim());
    const key = caseInsensitive ? norm.toLowerCase() : norm;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(norm);
    }
  }
  return out;
}

export function describeEffectiveFilesystemScope(opts: {
  savedAllowedDirectories: readonly string[];
  labSessionActive: boolean;
  platform?: NodeJS.Platform;
}): string[] {
  const plat = opts.platform ?? process.platform;
  if (opts.labSessionActive) {
    return [
      'Effective BRC scope: / (temporary laboratory session overlay; saved allowedDirectories unchanged).',
      'OS permissions: enforced by the Linux kernel for the launching user (root in --lab-mode).',
    ];
  }
  if (!opts.savedAllowedDirectories.length) {
    return [
      'Effective BRC scope: default (no extra BRC directory restriction configured).',
      `OS permissions: file access is still strictly governed by ${plat === 'win32' ? 'Windows ACLs' : 'OS user/group permissions'} of the launching account.`,
    ];
  }
  return [
    `Effective BRC scope: restricted to ${opts.savedAllowedDirectories.length} configured director${opts.savedAllowedDirectories.length === 1 ? 'y' : 'ies'}.`,
    `OS permissions: BRC cannot grant access that the launching OS account does not already have.`,
  ];
}
