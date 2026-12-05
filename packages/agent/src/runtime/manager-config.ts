/**
 * Persistent local preferences shared by the `brc` interactive manager and CLI.
 *
 * Stored inside the existing `$BRC_HOME/config.json` under `managerPreferences`
 * (alongside top-level `allowedDirectories` and `blockedCommands`) so there is
 * never a second conflicting configuration file.
 *
 * Security invariants:
 * - Atomic writes with 0700 directory / 0600 file permissions.
 * - Strict input validation and automatic recovery from corrupt/invalid fields.
 * - Never persists temporary CLI `--lab-mode` session overlays.
 * - Not editable via remote MCP `set_config_value`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeRelayUrl } from '../transport/relay-url.js';
import {
  normalizeCapabilities,
  normalizeProfile,
  type PermissionProfileId,
} from './permissions.js';
import { deduplicateDirectories } from './directories.js';

export interface ManagerPreferences {
  relayUrl?: string;
  deviceName?: string;
  permissionProfile: PermissionProfileId;
  authorizedCapabilities: string[];
  openBrowser: boolean;
  enablePlugins: boolean;
  detachByDefault: boolean;
  pdfBrowserEnabled: boolean;
}

export interface LocalConfigState {
  configPath: string;
  preferences: ManagerPreferences;
  allowedDirectories: string[];
  blockedCommands: string[];
  recoveredFromInvalid?: string;
}

export function defaultManagerPreferences(platform: NodeJS.Platform = process.platform): ManagerPreferences {
  return {
    permissionProfile: 'standard',
    authorizedCapabilities: [],
    openBrowser: platform !== 'linux',
    enablePlugins: false,
    detachByDefault: platform === 'linux' || platform === 'win32' || platform === 'darwin',
    pdfBrowserEnabled: false,
  };
}

export function getLocalConfigPath(brcHome?: string): string {
  const homeDir = brcHome ?? process.env.BRC_HOME ?? path.join(os.homedir(), '.brc');
  return path.join(homeDir, 'config.json');
}

export function validateDeviceName(raw: string): { valid: boolean; value?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: false, error: 'Device name cannot be empty.' };
  if (trimmed.length > 80) return { valid: false, error: 'Device name must be 80 characters or fewer.' };
  if (/[\x00-\x1f\x7f-\x9f]/.test(trimmed)) return { valid: false, error: 'Device name must contain only printable characters.' };
  return { valid: true, value: trimmed };
}

export function sanitizeManagerPreferences(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
): ManagerPreferences {
  const defaults = defaultManagerPreferences(platform);
  if (!raw || typeof raw !== 'object') return defaults;
  const obj = raw as Record<string, unknown>;

  let relayUrl: string | undefined;
  if (typeof obj.relayUrl === 'string' && obj.relayUrl.trim()) {
    try {
      relayUrl = normalizeRelayUrl(obj.relayUrl, true);
    } catch {
      relayUrl = undefined;
    }
  }

  let deviceName: string | undefined;
  if (typeof obj.deviceName === 'string' && obj.deviceName.trim()) {
    const v = validateDeviceName(obj.deviceName);
    if (v.valid) deviceName = v.value;
  }

  const permissionProfile = normalizeProfile(obj.permissionProfile);
  const authorizedCapabilities = normalizeCapabilities(
    Array.isArray(obj.authorizedCapabilities) ? (obj.authorizedCapabilities as string[]) : [],
  );

  return {
    ...(relayUrl ? { relayUrl } : {}),
    ...(deviceName ? { deviceName } : {}),
    permissionProfile,
    authorizedCapabilities,
    openBrowser: typeof obj.openBrowser === 'boolean' ? obj.openBrowser : defaults.openBrowser,
    enablePlugins: typeof obj.enablePlugins === 'boolean' ? obj.enablePlugins : defaults.enablePlugins,
    detachByDefault: typeof obj.detachByDefault === 'boolean' ? obj.detachByDefault : defaults.detachByDefault,
    pdfBrowserEnabled: typeof obj.pdfBrowserEnabled === 'boolean' ? obj.pdfBrowserEnabled : defaults.pdfBrowserEnabled,
  };
}

function writeJsonAtomicPrivate(filePath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  }
  fs.renameSync(tmp, filePath);
}

export function loadLocalConfig(
  brcHome?: string,
  platform: NodeJS.Platform = process.platform,
): LocalConfigState {
  const configPath = getLocalConfigPath(brcHome);
  const defaults = defaultManagerPreferences(platform);
  if (!fs.existsSync(configPath)) {
    return {
      configPath,
      preferences: defaults,
      allowedDirectories: [],
      blockedCommands: [],
    };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        configPath,
        preferences: defaults,
        allowedDirectories: [],
        blockedCommands: [],
        recoveredFromInvalid: 'config.json did not contain a JSON object; using safe defaults.',
      };
    }
    const obj = parsed as Record<string, unknown>;
    return {
      configPath,
      preferences: sanitizeManagerPreferences(obj.managerPreferences, platform),
      allowedDirectories: Array.isArray(obj.allowedDirectories)
        ? deduplicateDirectories(obj.allowedDirectories as string[])
        : [],
      blockedCommands: Array.isArray(obj.blockedCommands)
        ? (obj.blockedCommands as unknown[]).filter((x): x is string => typeof x === 'string')
        : [],
    };
  } catch (err) {
    return {
      configPath,
      preferences: defaults,
      allowedDirectories: [],
      blockedCommands: [],
      recoveredFromInvalid: `Could not parse ${configPath} (${err instanceof Error ? err.message : 'invalid JSON'}); using safe defaults.`,
    };
  }
}

/**
 * Atomically update `config.json` while preserving all unrelated keys
 * (such as `blockedCommands`, `defaultShell`, `fileReadLineLimit`, etc.).
 */
export function updateLocalConfig(
  mutator: (current: {
    raw: Record<string, unknown>;
    preferences: ManagerPreferences;
    allowedDirectories: string[];
  }) => void,
  brcHome?: string,
  platform: NodeJS.Platform = process.platform,
): LocalConfigState {
  const configPath = getLocalConfigPath(brcHome);
  let raw: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Back up corrupt file before overwriting so operator never loses data silently.
      try {
        fs.copyFileSync(configPath, `${configPath}.corrupt.${Date.now()}.bak`);
      } catch { /* best effort */ }
      raw = {};
    }
  }

  const preferences = sanitizeManagerPreferences(raw.managerPreferences, platform);
  const allowedDirectories = Array.isArray(raw.allowedDirectories)
    ? deduplicateDirectories(raw.allowedDirectories as string[])
    : [];

  mutator({ raw, preferences, allowedDirectories });

  raw.managerPreferences = sanitizeManagerPreferences(preferences, platform);
  raw.allowedDirectories = deduplicateDirectories(allowedDirectories);
  writeJsonAtomicPrivate(configPath, raw);

  return loadLocalConfig(brcHome, platform);
}
