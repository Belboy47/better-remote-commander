/**
 * Local operator opt-in for dedicated Linux engineering & network-lab hosts.
 *
 * Security invariants:
 * - Only activatable locally via CLI `--lab-mode` on Linux as root (uid 0).
 * - Never persisted to `config.json` and never toggleable remotely via MCP tools.
 * - Starting lab mode performs no firewall or networking mutations by itself.
 * - Unblocks only explicitly scoped Linux networking/firewall/diagnostics commands;
 *   all unrelated safety blocklist entries (disk formatting, user/account changes,
 *   shutdown/reboot, privilege escalation binaries, etc.) remain enforced.
 */

export const LAB_NETWORKING_COMMANDS: readonly string[] = Object.freeze([
  // Firewall and packet filtering
  'iptables',
  'ip6tables',
  'iptables-save',
  'iptables-restore',
  'ip6tables-save',
  'ip6tables-restore',
  'iptables-nft',
  'ip6tables-nft',
  'iptables-legacy',
  'ip6tables-legacy',
  'ebtables',
  'arptables',
  'nft',
  'ufw',
  'firewalld',
  'firewall-cmd',
  'firewall',
  'ipset',
  'conntrack',

  // Interfaces, IP addressing, routing, traffic control, namespaces
  'ip',
  'tc',
  'ss',
  'netstat',
  'route',
  'ifconfig',
  'brctl',
  'bridge',
  'ethtool',
  'sysctl',
  'nmcli',
  'networkctl',
  'resolvectl',
  'dhclient',
  'arp',
  'ndisc6',

  // Tunnel and VPN configuration
  'wg',
  'wg-quick',
  'openvpn',
  'ipsec',
  'swanctl',
  'socat',

  // Network diagnostics and performance testing
  'ping',
  'ping6',
  'traceroute',
  'traceroute6',
  'tracepath',
  'mtr',
  'iperf',
  'iperf3',
  'tcpdump',
  'tshark',
  'nmap',
  'dig',
  'nslookup',
  'host',
  'nc',
  'ncat',
  'curl',
  'wget',
  'whois',
]);

const LAB_NETWORKING_SET = new Set(LAB_NETWORKING_COMMANDS.map((c) => c.toLowerCase()));

export function isLabNetworkingCommand(command: string): boolean {
  return LAB_NETWORKING_SET.has(command.trim().toLowerCase());
}

export interface LabLaunchOptions {
  /** True only after local handoff verification inside a `--detach` worker process. */
  detachedWorker?: boolean;
}

export function validateLabLaunch(
  args: readonly string[],
  platform: NodeJS.Platform,
  uid: number | undefined,
  interactive: boolean,
  options: LabLaunchOptions = {},
): void {
  if (!args.includes('--lab-mode')) return;
  if (platform !== 'linux' || uid !== 0) {
    throw new Error('--lab-mode requires a dedicated Linux host and a controller launched as root.');
  }
  if (!options.detachedWorker) {
    if (!interactive || args.includes('--non-interactive') || args.includes('--auto-connect')) {
      throw new Error('--lab-mode requires a manually started interactive terminal session.');
    }
  }
  const incompatible = [
    '--allow-dir',
    '--install-service',
    '--uninstall-service',
    '--logout',
    '--forget-relay',
    '--status',
    '--stop',
    '--logs',
    '--list-plugins',
    '--add-plugin',
    '--remove-plugin',
    '--enable-plugin',
    '--disable-plugin',
    '--update-plugins',
  ];
  if (incompatible.some((arg) => args.includes(arg))) {
    throw new Error('--lab-mode cannot be combined with a persistent configuration, lifecycle query, or service operation.');
  }
}

/**
 * Runtime-only policy overlay for an authorized lab session.
 * - Grants temporary `/` filesystem scope without modifying `config.json`.
 * - Removes only explicitly scoped Linux networking/firewall commands from the
 *   effective session `blockedCommands` list while preserving all other blocked commands.
 */
export function labSessionConfig<T extends Record<string, unknown>>(saved: T, active: boolean): T {
  if (!active) return { ...saved };
  const savedBlocked = Array.isArray(saved.blockedCommands) ? saved.blockedCommands : [];
  const effectiveBlocked = savedBlocked.filter(
    (entry) => typeof entry !== 'string' || !LAB_NETWORKING_SET.has(entry.trim().toLowerCase()),
  );
  return {
    ...saved,
    allowedDirectories: ['/'],
    blockedCommands: effectiveBlocked,
  };
}

export interface LabPolicySummary {
  enabled: boolean;
  filesystemScope: string | null;
  networkingAuthorized: boolean;
  authorizedNetworkingCommands: readonly string[];
}

export function getLabPolicySummary(active: boolean): LabPolicySummary {
  return {
    enabled: active,
    filesystemScope: active ? '/' : null,
    networkingAuthorized: active,
    authorizedNetworkingCommands: active ? LAB_NETWORKING_COMMANDS : [],
  };
}
