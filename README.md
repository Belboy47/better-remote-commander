# Better Remote Commander (BRC)

**Better Remote Commander (BRC)** is a focused remote-execution and infrastructure-management agent and MCP relay designed for AI-assisted engineering, systems administration, network experimentation, and remote software development.

- **Public repository**: [https://github.com/Belboy47/better-remote-commander](https://github.com/Belboy47/better-remote-commander)
- **npm package**: [`@belboy47/brc-agent`](https://www.npmjs.com/package/@belboy47/brc-agent)
- **Executables**: `brc-lab-agent` (primary, preserved for backward compatibility) and `brc-agent` (general alias)
- **Runtime**: Node.js `>=22.13` (Node.js 24 LTS recommended)

---

## Overview

Modern AI coding assistants and engineering agents need a reliable, auditable way to inspect, configure, test, and maintain remote Linux and Windows machines without requiring inbound firewall holes, ad-hoc SSH wrappers, or vendor-locked plugins.

BRC solves this with a lightweight, outbound-only device agent (`@belboy47/brc-agent`) paired to an operator-controlled MCP relay. Each managed machine initiates an authenticated outbound WebSocket connection to the relay and exposes structured file, process, terminal, git, code-navigation, and diagnostic tools under local operator policy.

BRC is intentionally kept as a **focused execution component** rather than a monolithic AI orchestration platform. It remains interoperable across independently replaceable AI providers, MCP clients, and external orchestration systems without mandatory dependencies on any specific AI platform.

## Vision

BRC is evolving to support:

- **AI-assisted Linux and Windows administration**: structured inspection, configuration, diagnostics, and maintenance across heterogeneous hosts.
- **Controlled network engineering and experimentation**: repeatable firewall, routing, traffic-control, namespace, and tunnel experiments on authorized hosts.
- **Reproducible scientific and performance experiments**: deterministic command execution and remote instrumentation without manual terminal babysitting.
- **Remote software development and testing**: editing, building, and running verification suites directly on target machines.
- **Composable agent interoperability**: clean MCP boundaries so any compatible AI assistant, coding agent, or external orchestration/knowledge-management system can delegate authorized tasks to BRC.
- **Human-controlled authorization and accountable execution**: elevated capabilities remain local operator opt-ins, never silently enabled by a remote caller.

### Implemented vs. Future Objectives

| Area | Implemented in v2.0.18 | Future Objectives |
|---|---|---|
| Remote execution & file/code tools | Outbound WebSocket agent, MCP tool dispatch, bounded scheduling, Windows & Linux support | Fine-grained per-tool approval policies and structured audit exports |
| Laboratory networking (`--lab-mode`) | Local root opt-in granting temporary `/` scope and scoped Linux firewall/networking commands (`iptables`, `ip6tables`, `nft`, `ufw`, `firewall-cmd`, `ip`, `tc`, `wg`, diagnostics) | Scoped capability profiles (e.g., read-only diagnostics vs. full network-lab profiles) |
| Detached execution (`--detach`) | Linux session detachment surviving SSH disconnect + `--status`, `--stop`, `--logs` | Multi-instance named profiles and optional structured JSON status output |
| Interoperability | Provider-agnostic MCP relay protocol (`brc-shared` v2.0.17 compatible) | Formalized external orchestrator integration guides and telemetry-free audit hooks |

## Architecture

```mermaid
flowchart LR
    AI["AI Assistants & Coding Agents"] -->|"MCP (HTTPS / OAuth)"| Relay["BRC Relay"]
    Orch["External Orchestration & Knowledge Systems"] -.->|"Optional MCP / Workflow Integration"| Relay
    Relay <-->|"Outbound Authenticated WebSocket"| Agent1["BRC Agent (Linux Server / Lab Host)"]
    Relay <-->|"Outbound Authenticated WebSocket"| Agent2["BRC Agent (Windows Workstation)"]
    Agent1 -->|"Local Policy + OS Permissions"| Host1["Managed Linux Host"]
    Agent2 -->|"Local Policy + OS Permissions"| Host2["Managed Windows Host"]
```

- **AI assistants and coding agents** connect to the BRC relay over standard MCP and select which paired device to target.
- **BRC relay** authenticates clients and devices, routes tool calls and cancellations, and manages pairing approval without requiring inbound ports on managed machines.
- **Remote BRC agents (`@belboy47/brc-agent`)** run on each managed host, enforce local filesystem and command policies (`config.json` + runtime mode overlays), and execute authorized tool calls.
- **Managed machines** retain their native operating-system user/group permissions, firewall state, and local configuration.
- **External orchestration and knowledge-management systems** can coordinate tasks above the relay without coupling into the agent runtime.

## Installation

### Fresh Linux Server (Ubuntu / Debian) with Node.js 24 LTS

1. **Install Node.js 24 LTS via NodeSource** and verify that APT selects the NodeSource repository candidate (not an older distro package):

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg

curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -

# Verify APT selects the NodeSource Node.js 24 candidate before installing
apt-cache policy nodejs

sudo apt-get install -y nodejs
```

Confirm that `apt-cache policy nodejs` shows a `24.x` candidate from `https://deb.nodesource.com/node_24.x` before continuing.

2. **Verify Node.js and npm versions** (minimum Node.js `22.13`, recommended `24 LTS`):

```bash
node -v
npm -v
```

3. **Install `@belboy47/brc-agent` headlessly** (skipping Puppeteer browser downloads):

```bash
PUPPETEER_SKIP_DOWNLOAD=true npm install -g @belboy47/brc-agent
```

4. **Verify installation**:

```bash
brc-lab-agent --help
```

### Updating an Existing Installation

Update to the latest regular release without specifying any distribution tag:

```bash
PUPPETEER_SKIP_DOWNLOAD=true npm update -g @belboy47/brc-agent
```

### Windows Installation

1. Install **Node.js 24 LTS** (or `>=22.13`) from [nodejs.org](https://nodejs.org/) or `winget install OpenJS.NodeJS.LTS`.
2. In PowerShell, install the package without Puppeteer browser downloads:

```powershell
$env:PUPPETEER_SKIP_DOWNLOAD = "true"
npm install -g @belboy47/brc-agent
```

3. Update later in PowerShell:

```powershell
$env:PUPPETEER_SKIP_DOWNLOAD = "true"
npm update -g @belboy47/brc-agent
```

4. Start interactively or register a login service:

```powershell
brc-lab-agent --relay https://relay.example.com --name My-Workstation --no-plugins
brc-lab-agent --install-service --no-plugins
```

> **Executable note**: Both `brc-lab-agent` and `brc-agent` are provided by `@belboy47/brc-agent`. If an older upstream `brc-agent` package is installed globally on the same machine, uninstall it first or invoke `brc-lab-agent` directly.

## Usage

All examples below use placeholder relay URLs (`https://relay.example.com`) and device names (`lab-node-01`). Replace them with your own relay endpoint and host label.

### Standard Foreground Execution

```bash
brc-lab-agent --relay https://relay.example.com --name server-01 --no-browser --no-plugins
```

On first run, the agent prints a pairing URL and code for approval in your relay dashboard. Subsequent runs reuse the saved credentials in `~/.brc/credentials.json` (or `$BRC_HOME`).

### Laboratory Networking Mode (`--lab-mode`)

On a dedicated Linux host, launch manually as `root` from an interactive terminal to authorize temporary `/` filesystem scope and Linux networking/firewall administration:

```bash
sudo brc-lab-agent --relay https://relay.example.com --name lab-node-01 --lab-mode --no-browser --no-plugins
```

- Starting `--lab-mode` **does not** alter firewall rules, disable security services, or modify networking on its own.
- Authorized commands include `iptables`, `ip6tables`, `iptables-save`, `iptables-restore`, `ip6tables-save`, `ip6tables-restore`, `nft`, `ufw`, `firewalld`, `firewall-cmd`, `ip`, `tc`, `wg`, `wg-quick`, `ss`, `sysctl`, `iperf3`, `tcpdump`, `ping`, `mtr`, and related Linux networking diagnostics.
- Unrelated safety blocklist commands (`mkfs`, `format`, `fdisk`, `dd`, `sudo`, `su`, `passwd`, `useradd`, `shutdown`, `reboot`, `poweroff`, `visudo`, etc.) remain blocked.
- The lab policy overlay is **runtime-only** and is never written to `config.json`.

### Detached Execution & Lifecycle Management (Linux)

Run the agent detached so it continues operating after your SSH session disconnects—without requiring `tmux`, `screen`, or a persistent boot service:

```bash
# Standard detached agent
brc-lab-agent --relay https://relay.example.com --name server-01 --detach --no-browser --no-plugins

# Laboratory detached agent (completes interactive authorization/pairing before detaching)
sudo brc-lab-agent --relay https://relay.example.com --name lab-node-01 --lab-mode --detach --no-browser --no-plugins
```

Manage the detached instance:

```bash
# Inspect status, PID, mode, uptime, and log path
brc-lab-agent --status

# View recent redacted logs (default 50 lines)
brc-lab-agent --logs
brc-lab-agent --logs --lines 100

# Gracefully stop the detached instance (SIGTERM, then SIGKILL fallback if needed)
brc-lab-agent --stop
```

`--detach` does **not** create a `systemd` unit or enable startup after reboot. Use `--install-service` (standard mode only) if you explicitly want OS login persistence.

## Security Model

- **Local operator authorization**: Permission modes (`--lab-mode`, `--allow-dir`, `--detach`) are chosen locally by the operator at launch time. Remote MCP callers cannot enable `--lab-mode` or modify `blockedCommands` / `allowedDirectories` via `set_config_value`.
- **Relay authentication & device enrollment**: Agents connect outbound over TLS (`wss://`) using per-device tokens issued only after explicit relay enrollment approval. Tokens are stored in owner-only (`0600`) files under `$BRC_HOME` and redacted from detached logs and process metadata.
- **Permission scopes**:
  - **Standard mode**: enforces `allowedDirectories` and the full `blockedCommands` list (including `iptables` and `firewall`).
  - **Laboratory mode (`--lab-mode`)**: requires Linux `root` (`uid 0`) and an interactive launch; temporarily expands filesystem scope to `/` and unblocks only the explicitly listed Linux networking/firewall/diagnostics commands for that session.
- **Operating-system privileges**: BRC never elevates OS privileges. Standard runs execute with the launching user's OS permissions; `--lab-mode` relies on the operator explicitly launching as `root`.
- **Detached worker verification**: Detached workers validate a short-lived, single-use `0600` local handoff token written by the interactive parent process, preventing unattended scripts from bypassing interactive authorization for `--lab-mode`.
- **Risks & responsible use**: Running any remote execution agent as `root` with firewall and `/` access carries substantial operational risk (including accidental lockout or service disruption). Use `--lab-mode` only on dedicated, authorized infrastructure where you have console/recovery access.

## Roadmap

Planned areas for future releases (not implemented in v2.0.18):

- Scoped, operator-selectable capability profiles (e.g., read-only diagnostics vs. full network-lab mode).
- Structured local audit event streams for compliance and experiment reproducibility.
- Named multi-instance support for detached Linux agents.
- Expanded automated cross-platform and containerized Linux integration test coverage in CI.

## Attribution and Licensing

This project is an **independently maintained derivative** of [Better Remote Commander](https://github.com/shahidx0x/better-remote-commander) by `shahidx0x` and its contributors, with its own development direction, packaging (`@belboy47/brc-agent`), and release cadence.

Core tool implementations under `packages/agent/src/core/` include code derived from [Desktop Commander MCP](https://github.com/wonderwhy-er/DesktopCommanderMCP) (MIT License, Copyright (c) 2024–2025 Eduard Ruzga and Desktop Commander Contributors).

All original upstream copyright notices, [`LICENSE`](./LICENSE), [`NOTICE`](./NOTICE), and [`packages/agent/src/core/LICENSE-desktop-commander`](./packages/agent/src/core/LICENSE-desktop-commander) are preserved under the MIT License.
