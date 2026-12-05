# Better Remote Commander (BRC)

**Better Remote Commander (BRC)** is a focused remote-execution and infrastructure-management utility and MCP relay for AI-assisted engineering, systems administration, network experimentation, and remote software development.

- **Public repository**: [https://github.com/Belboy47/better-remote-commander](https://github.com/Belboy47/better-remote-commander)
- **npm package**: [`@belboy47/brc-agent`](https://www.npmjs.com/package/@belboy47/brc-agent)
- **Unified executable**: `brc` (replaces `brc-agent` and `brc-lab-agent` in v3.0.0)
- **Runtime**: Node.js `>=22.13` (Node.js 24 LTS recommended)

---

## Migration from v2.x (`brc-agent` / `brc-lab-agent` → `brc`)

> **Breaking CLI change in v3.0.0**: `@belboy47/brc-agent` now exposes a single unified executable: **`brc`**. The legacy `brc-agent` and `brc-lab-agent` entry points have been removed from the package.

To upgrade cleanly from `v2.0.18` (or `v2.0.17-lab.1`):
1. Stop any running detached agent before or right after upgrading (`brc --stop` recognizes and safely stops legacy `v2.0.18` detached processes without leaving orphans).
2. Update the package:
   ```bash
   PUPPETEER_SKIP_DOWNLOAD=true npm update -g @belboy47/brc-agent
   ```
3. Replace `brc-lab-agent` / `brc-agent` with `brc` in your scripts and workflows. Your existing `~/.brc/credentials.json` and `~/.brc/config.json` are preserved automatically.

---

## Overview

Modern AI assistants and engineering agents need a reliable, auditable way to inspect, configure, test, and maintain remote Linux and Windows machines without requiring inbound firewall holes, ad-hoc SSH wrappers, or vendor-locked plugins.

BRC provides a single locally manageable utility (`brc`) that combines:
- An **interactive terminal manager** (`brc` with no arguments in a TTY) for configuring relays, managing permitted directories and scoped permission profiles, starting/stopping/restarting detached agents, inspecting logs, and installing updates.
- Full **manual CLI operation** (`brc --relay ... --detach ...`) for scripts, automation, and non-interactive environments.

BRC remains a **focused execution component** rather than a monolithic AI orchestration platform, staying interoperable across independently replaceable AI providers, MCP clients, and external orchestration systems.

## Vision

BRC is evolving to support:
- **AI-assisted Linux and Windows administration**: structured inspection, configuration, diagnostics, and maintenance across heterogeneous hosts.
- **Controlled network engineering and experimentation**: repeatable firewall, routing, traffic-control, namespace, and tunnel experiments on authorized hosts.
- **Reproducible scientific and performance experiments**: deterministic command execution and remote instrumentation without manual terminal babysitting.
- **Remote software development and testing**: editing, building, and running verification suites directly on target machines.
- **Human-controlled authorization and accountable execution**: elevated capabilities remain explicit local operator opt-ins, never silently enabled by a remote caller.

## Architecture

```mermaid
flowchart LR
    AI["AI Assistants & Coding Agents"] -->|"MCP (HTTPS / OAuth)"| Relay["BRC Relay"]
    Orch["External Orchestration & Knowledge Systems"] -.->|"Optional MCP / Workflow Integration"| Relay
    Relay <-->|"Outbound Authenticated WebSocket"| Agent1["brc (Linux Server / Lab Host)"]
    Relay <-->|"Outbound Authenticated WebSocket"| Agent2["brc (Windows Workstation)"]
    Agent1 -->|"Local Policy + OS Permissions"| Host1["Managed Linux Host"]
    Agent2 -->|"Local Policy + OS Permissions"| Host2["Managed Windows Host"]
```

## Installation & Updates

### Fresh Linux Server (Ubuntu / Debian) with Node.js 24 LTS

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg

curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -

# Confirm APT selects the NodeSource Node.js 24 candidate
apt-cache policy nodejs

sudo apt-get install -y nodejs
node -v
npm -v

# Clean install (no Puppeteer/Chromium downloaded by default)
npm install -g @belboy47/brc-agent

brc --version
```

### Updating an Existing Installation

```bash
npm update -g @belboy47/brc-agent
```

You can also check for and install updates directly from inside the interactive manager (`brc` → option `10`), which stops any running detached agent safely before upgrading and never silently restarts with elevated permissions.

### Windows Installation

```powershell
npm install -g @belboy47/brc-agent
brc --version
```

Update in PowerShell:

```powershell
npm update -g @belboy47/brc-agent
```

### Optional PDF Browser Extension (On-Demand)

Markdown-to-PDF rendering (`write_pdf`) is **not** installed by default so `npm install` stays fast and lightweight. Enable or disable it anytime:

```bash
brc --enable-pdf-browser
brc --disable-pdf-browser
brc --pdf-browser-status
```

Or toggle it directly inside the interactive manager under **7) Features & Modes**.

## Interactive BRC Manager

Run `brc` with no arguments in an interactive terminal to open the manager (identical workflow on Linux and Windows):

```text
+----------------------------------------------------------------------------+
|  BRC v3.1.0 (linux)  |  Better Remote Commander Interactive Manager        |
+----------------------------------------------------------------------------+
|  Agent State     : RUNNING (PID 18422, uptime 2h 14m 8s)                   |
|  Relay Status    : connected                                               |
|  Device Name     : lab-node-01                                             |
|  Relay Address   : https://relay.example.com                               |
|  Active Profile  : lab-networking                                          |
|  Execution Mode  : detached                                                |
+----------------------------------------------------------------------------+

  1) Start agent                       7) Features & Modes (flags & toggles)
  2) Stop agent                        8) Manage permissions & capabilities
  3) Restart agent                     9) View agent logs
  4) Display detailed agent status    10) Check for and install BRC updates
  5) Configure relay & device name    11) Stop agent and exit manager
  6) Manage permitted directories     12) Exit manager (leave agent running)

Select an option [1-12]:
```

### Features & Modes (`brc` → option `7`)
Inspect and toggle every CLI-equivalent feature in one screen—showing both **Saved** and **Live** status (`--detach`, `--lab-mode`, `--no-browser`, `--no-plugins`, `--enable-pdf-browser`, scoped capability groups, and `--allow-dir`), with explicit confirmation for elevated modes and controlled restart prompts.

### Default Detached Workflow (Linux & Windows)
1. Run `brc` (or `sudo brc` on Linux / elevated Administrator terminal on Windows for laboratory networking).
2. Configure relay address, device name, directories, and features once (saved in `~/.brc/config.json`).
3. Choose **1) Start agent**. Any required pairing/authorization runs interactively first, then the agent detaches automatically (hidden console window on Windows, `SIGHUP`-immune on Linux).
4. Choose **12) Exit manager** or close the terminal/SSH session—the authorized agent stays running.

## Manual CLI Usage

Passing arguments runs the requested operation directly without opening the manager:

```bash
# Foreground standard launch
brc --relay https://relay.example.com --name server-01 --no-browser --no-plugins

# Laboratory networking + detached launch (Linux root or Windows Admin)
sudo brc --relay https://relay.example.com --name lab-node-01 --lab-mode --no-browser --no-plugins --detach

# Lifecycle commands (Linux & Windows; operate on the same instance as the manager)
brc --status
brc --logs --lines 100
brc --restart
brc --stop

# Optional PDF browser extension, version & help
brc --enable-pdf-browser
brc --version
brc --help
```

**Non-interactive behavior**: When `brc` is invoked with no arguments in a non-interactive shell (`!stdin.isTTY || !stdout.isTTY`), it does not open the manager menu; it connects non-interactively using saved credentials/preferences or exits immediately with a clear error if no relay is configured.

## Persistent Configuration, Permissions & Directories

All manager preferences and CLI policies share a single source of truth (`~/.brc/config.json`, written atomically with `0700`/`0600` permissions) alongside `~/.brc/credentials.json`:

- **Permission profiles (`brc` → option `7` or `8`)**:
  - `standard`: Default safety blocklist and saved `allowedDirectories`.
  - `lab-networking`: Linux `root` or Windows Administrator opt-in granting temporary host scope and authorized firewall/networking/diagnostic commands (`iptables`, `ip6tables`, `nft`, `ufw`, `firewall-cmd`, `ip`, `tc`, `wg`, `iperf3`, `tcpdump`, `ping`, `mtr`, `ss` on Linux; `netsh`, `ipconfig`, `route`, `arp`, `ping`, `tracert`, `wg`, `iperf3` on Windows).
  - `custom`: Explicit local authorization of individual scoped capability groups (`networking-firewall`, `system-services`, `storage-mounts`, `user-accounts`, `power-control`, `windows-admin`), each requiring fresh local confirmation and revocable at any time.
- **Permitted directory manager (`brc` → option `6`)**:
  - List, add, remove, and reset `allowedDirectories` with path existence, directory-type, and symlink real-path validation.
  - Clearly distinguishes BRC's application-level allowlist from OS-level user/group permissions and offers a controlled restart when a running agent needs to apply changes.

## Security Model & Platform Parity

- **Local operator control**: Permission profiles, capability groups, `blockedCommands`, and `allowedDirectories` can only be changed locally on the host. Remote MCP `set_config_value` calls attempting to modify them are rejected.
- **No silent boot persistence**: `--detach` survives terminal/SSH close without creating `systemd` units or Windows Task Scheduler tasks. Use `--install-service` (standard mode) only when you explicitly want OS login startup.
- **Detached worker verification**: Detached workers consume a single-use `0600` local handoff token written by the interactive parent process and verify process identity before signaling (`/proc/<pid>/stat` start ticks + `cmdline` on Linux; `Win32_Process` `CreationDate` + `CommandLine` on Windows).

## Attribution and Licensing

This repository is an **independently maintained derivative** of [Better Remote Commander](https://github.com/shahidx0x/better-remote-commander) by `shahidx0x` and its contributors, with core tool code under `packages/agent/src/core/` derived from [Desktop Commander MCP](https://github.com/wonderwhy-er/DesktopCommanderMCP). All upstream copyright notices and MIT licenses are preserved in [`LICENSE`](./LICENSE), [`NOTICE`](./NOTICE), and [`packages/agent/src/core/LICENSE-desktop-commander`](./packages/agent/src/core/LICENSE-desktop-commander).
