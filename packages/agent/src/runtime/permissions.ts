/**
 * Locally controlled permission profiles and scoped capability management.
 *
 * Security invariants:
 * - Permission profiles and authorized capabilities can only be changed locally
 *   by the host operator (CLI or local interactive manager), never by remote MCP callers.
 * - Relay authentication, device enrollment, and OS permissions are always preserved.
 * - Starting the agent in any profile performs no host/firewall mutations on its own.
 */
import { LAB_NETWORKING_COMMANDS } from './lab-mode.js';

export type PermissionProfileId = 'standard' | 'lab-networking' | 'custom' | 'unrestricted';

export interface CapabilityGroup {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly riskLevel: 'moderate' | 'high';
  readonly requiresRootOnLinux?: boolean;
  readonly commands: readonly string[];
}

export const CAPABILITY_GROUPS: readonly CapabilityGroup[] = Object.freeze([
  {
    id: 'networking-firewall',
    label: 'Laboratory Networking & Firewall',
    description: 'Linux firewall rules (iptables/ip6tables/nft/ufw/firewall-cmd), interfaces, routing, tc, namespaces, tunnels (WireGuard/OpenVPN/IPsec), and network diagnostics.',
    riskLevel: 'moderate',
    requiresRootOnLinux: true,
    commands: LAB_NETWORKING_COMMANDS,
  },
  {
    id: 'system-services',
    label: 'System Services & Package Management',
    description: 'Manage system daemons, journal logs, and OS packages (systemctl, service, journalctl, apt/apt-get, dpkg, dnf, yum, pacman).',
    riskLevel: 'moderate',
    commands: Object.freeze([
      'systemctl', 'service', 'journalctl', 'apt', 'apt-get', 'dpkg', 'dnf', 'yum', 'pacman', 'snap',
    ]),
  },
  {
    id: 'storage-mounts',
    label: 'Storage & Filesystem Mounts',
    description: 'Mount/unmount filesystems and manage disk/partition tools (mount, umount, fdisk, parted, dd, mkfs, format). High impact.',
    riskLevel: 'high',
    requiresRootOnLinux: true,
    commands: Object.freeze([
      'mount', 'umount', 'fdisk', 'parted', 'dd', 'mkfs', 'format',
    ]),
  },
  {
    id: 'user-accounts',
    label: 'Local User & Group Administration',
    description: 'Create or modify local OS users and groups (useradd, adduser, usermod, groupadd, chsh, passwd). High impact.',
    riskLevel: 'high',
    requiresRootOnLinux: true,
    commands: Object.freeze([
      'useradd', 'adduser', 'usermod', 'groupadd', 'chsh', 'passwd',
    ]),
  },
  {
    id: 'power-control',
    label: 'Host Power & Reboot Control',
    description: 'Reboot or shut down the host (reboot, shutdown, halt, poweroff). High impact.',
    riskLevel: 'high',
    requiresRootOnLinux: true,
    commands: Object.freeze([
      'reboot', 'shutdown', 'halt', 'poweroff',
    ]),
  },
  {
    id: 'windows-admin',
    label: 'Windows System & Network Administration',
    description: 'Windows network, service, and registry utilities (netsh, net, sc, reg, sfc, bcdedit, takeown, cipher).',
    riskLevel: 'high',
    commands: Object.freeze([
      'netsh', 'net', 'sc', 'reg', 'sfc', 'bcdedit', 'takeown', 'cipher',
    ]),
  },
]);

const GROUP_MAP = new Map<string, CapabilityGroup>(CAPABILITY_GROUPS.map((g) => [g.id, g]));

export function getCapabilityGroup(id: string): CapabilityGroup | undefined {
  return GROUP_MAP.get(id);
}

export function normalizeCapabilities(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim().toLowerCase();
    if (GROUP_MAP.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

export function normalizeProfile(raw: unknown): PermissionProfileId {
  if (raw === 'standard' || raw === 'lab-networking' || raw === 'custom' || raw === 'unrestricted') return raw;
  return 'standard';
}

export interface EffectivePermissionPolicy {
  profile: PermissionProfileId;
  authorizedCapabilities: string[];
  unblockedCommands: string[];
  unrestricted: boolean;
  filesystemScope: string[] | 'root';
}

/**
 * Resolve effective runtime command unblocking and filesystem scope from
 * saved preferences + any active runtime `--lab-mode` or `--unrestricted` overlay.
 */
export function resolveEffectivePermissions(opts: {
  profile: PermissionProfileId;
  authorizedCapabilities: readonly string[];
  savedAllowedDirectories: readonly string[];
  labSessionActive: boolean;
  unrestrictedSessionActive?: boolean;
}): EffectivePermissionPolicy {
  const caps = new Set<string>(normalizeCapabilities(opts.authorizedCapabilities));
  let profile: PermissionProfileId = normalizeProfile(opts.profile);

  if (opts.unrestrictedSessionActive || profile === 'unrestricted') {
    return {
      profile: 'unrestricted',
      authorizedCapabilities: CAPABILITY_GROUPS.map((g) => g.id),
      unblockedCommands: [],
      unrestricted: true,
      filesystemScope: 'root',
    };
  }

  if (opts.labSessionActive || profile === 'lab-networking') {
    caps.add('networking-firewall');
    if (opts.labSessionActive) profile = 'lab-networking';
  }

  if (profile === 'standard' && !opts.labSessionActive) {
    return {
      profile: 'standard',
      authorizedCapabilities: [],
      unblockedCommands: [],
      unrestricted: false,
      filesystemScope: [...opts.savedAllowedDirectories],
    };
  }

  const unblocked = new Set<string>();
  for (const id of caps) {
    const g = GROUP_MAP.get(id);
    if (g) {
      for (const cmd of g.commands) unblocked.add(cmd.toLowerCase());
    }
  }

  return {
    profile,
    authorizedCapabilities: [...caps],
    unblockedCommands: [...unblocked],
    unrestricted: false,
    filesystemScope: opts.labSessionActive ? 'root' : [...opts.savedAllowedDirectories],
  };
}

/**
 * Apply runtime permission overlay to a config snapshot without mutating saved config.
 */
export function applyPermissionOverlay<T extends Record<string, unknown>>(
  saved: T,
  policy: EffectivePermissionPolicy,
  platform: NodeJS.Platform = process.platform,
): T {
  if (policy.unrestricted) {
    return {
      ...saved,
      allowedDirectories: platform === 'win32' ? [] : ['/'],
      blockedCommands: [],
    };
  }
  const savedBlocked = Array.isArray(saved.blockedCommands) ? saved.blockedCommands : [];
  const unblockSet = new Set(policy.unblockedCommands.map((c) => c.toLowerCase()));
  const effectiveBlocked = unblockSet.size === 0
    ? [...savedBlocked]
    : savedBlocked.filter((entry) => typeof entry !== 'string' || !unblockSet.has(entry.trim().toLowerCase()));

  const effectiveAllowedDirs = policy.filesystemScope === 'root'
    ? (platform === 'win32' ? [] : ['/'])
    : Array.isArray(saved.allowedDirectories) ? [...saved.allowedDirectories] : [];

  return {
    ...saved,
    allowedDirectories: effectiveAllowedDirs,
    blockedCommands: effectiveBlocked,
  };
}
