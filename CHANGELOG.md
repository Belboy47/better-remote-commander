# Changelog

All notable changes to this independently maintained Better Remote Commander (BRC) project are documented in this file.

## [3.1.4] - 2026-12-15

### Fixed
- **Cross-platform single-instance lock & orphan worker cleanup (`packages/agent/src/runtime/detach.ts`, `packages/agent/src/cli.ts`)**:
  - Added atomic per-`deviceId` lock acquisition (`O_CREAT | O_EXCL` on `$BRC_HOME/run/instance-<deviceId>.lock`) across Windows, Linux, macOS, and Termux so two foreground or detached BRC agents can no longer run concurrently with the same `deviceId` and kick each other off the relay.
  - Terminated slow-starting detached children on startup timeout instead of leaving orphan background workers running.
- **Relay duplicate-connection eviction & stability-gated reconnect backoff (`packages/relay/src/device-hub.ts`, `packages/agent/src/transport/ws-client.ts`, `packages/agent/src/cli.ts`)**:
  - Updated the relay to close replaced device sockets with explicit close code `4409` (`replaced by newer connection`) instead of abrupt termination (`1006`).
  - Stopped agent reconnect loops on `4409` eviction and gated reconnect backoff reset behind a 15-second post-`welcome` stability window to prevent 1-second thrashing against older relays.

## [3.1.3] - 2026-12-05

### Added
- **Unrestricted mode (`--unrestricted`) in Features & Modes & CLI (`packages/agent/src/runtime/permissions.ts`, `packages/agent/src/manager.ts`, `packages/agent/src/cli.ts`)**:
  - Added locally authorized Unrestricted mode toggle inside **Features & Modes** (`3) Unrestricted mode [--unrestricted]`) and CLI `--unrestricted` flag with explicit risk confirmation, disabling the BRC command blocklist and directory allowlist while preserving relay authentication, device enrollment, and OS user/group permissions.

### Fixed
- **Windows `spawn EINVAL` in update checker & PDF browser installer (`packages/agent/src/runtime/updater.ts`, `packages/agent/src/runtime/pdf-browser.ts`)**:
  - Invoked `npm.cmd` via `cmd.exe /d /s /c` on `win32`, resolving Node.js 24's `.cmd` spawn restriction (CVE-2024-27980) with zero deprecation warnings.
- **Relay Status showing `unknown` & detached log preservation (`packages/agent/src/runtime/activity.ts`, `packages/agent/src/runtime/detach.ts`, `packages/agent/src/transport/ws-client.ts`, `packages/agent/src/cli.ts`)**:
  - Prevented `activity.prune()` from deleting `$BRC_HOME/logs/agent.log` on detached startup and added live `relayState` updates (`connecting` / `connected` / `reconnecting`) directly in `$BRC_HOME/run/agent.json`.
- **Backspace erasing prompt text (`packages/agent/src/manager.ts`)**:
  - Switched text prompts in the interactive manager to native `readline` `rl.question()` so Backspace only deletes user input and never erases prompt text.
- **Submenu Enter & Ctrl+C behavior (`packages/agent/src/manager.ts`)**:
  - Pressing Enter on a blank submenu prompt now goes back one step.
  - Pressing `Ctrl+C` immediately exits the manager cleanly (code `130`) without persisting unfinalized edits.

## [3.1.2] - 2026-12-05

### Changed
- **C-Tunnel-inspired terminal UI polish (`packages/agent/src/manager.ts`)**:
  - Added bold ASCII `BRC` header logo, subtle version/platform subtitle, double-line Unicode section dividers (`═══`), aligned `KV` status rows (gray labels, bold/colored values), aligned `n) Title  description` hierarchical menu options, and consistent `[OK]` / `[!]` / `[X]` / `[*]` status prefixes.
  - Preserved single-keypress instant selection (no Enter required in a TTY), screen clearing on every transition, and pause-on-output.

## [3.1.1] - 2026-12-05

### Changed
- **Hierarchical single-key interactive manager (`packages/agent/src/manager.ts`)**:
  - Reorganized the flat main menu into 6 logical parent categories (`[1] Agent Control`, `[2] Connection & Identity`, `[3] Features & Modes`, `[4] Permissions & Scopes`, `[5] Permitted Directories`, `[6] Updates & Maintenance`) plus `[7] Stop Agent & Exit` and `[0] Exit Manager`.
  - Added single-keypress navigation (`0`–`9`, no Enter required in a TTY), screen clearing on every menu transition, pause-on-output before redraw, and ANSI colorized status/badge formatting.

## [3.1.0] - 2026-12-05

Cross-platform Windows + Linux parity, unified **Features & Modes** manager section, and zero-bloat installation with on-demand PDF browser extension.

### Added
- **Unified Windows + Linux detached execution (`packages/agent/src/runtime/detach.ts`)**:
  - Enabled `--detach`, `--status`, `--stop`, `--restart`, and `--logs` on **Windows** (with `windowsHide: true` and `Win32_Process` `CreationDate` + `CommandLine` recycled-PID verification) alongside Linux and macOS.
  - Interactive manager now defaults to detached execution on both Linux and Windows (without creating boot services).
- **Cross-platform `--lab-mode` (`packages/agent/src/runtime/lab-mode.ts`)**:
  - Extended `--lab-mode` to support **Windows Administrator** sessions (unblocking `netsh`, `firewall`, `ipconfig`, `route`, `arp`, `ping`, `tracert`, `pathping`, `nslookup`, `netstat`, `wg`, `wg-quick`, `iperf3`, `curl` while keeping `diskpart`, `format`, `bcdedit`, `reg`, `sc`, `net`, `runas`, `cipher`, `takeown`, `sfc`, `shutdown` blocked) alongside Linux `root` sessions.
- **Unified Features & Modes manager section (`packages/agent/src/manager.ts`)**:
  - Added option `7) Features & Modes (flags & toggles)` displaying every CLI-equivalent feature (`--detach`, `--lab-mode`, `--no-browser`, `--no-plugins`, `--enable-pdf-browser`, scoped capabilities, `--allow-dir`) with Saved vs. Live status and in-place toggles with confirmation for elevated modes and controlled restart prompts.
- **On-demand PDF browser extension (`packages/agent/src/runtime/pdf-browser.ts`)**:
  - Removed `md-to-pdf` / Puppeteer from default `dependencies` so `npm install -g @belboy47/brc-agent` installs cleanly without downloading Chromium or requiring `PUPPETEER_SKIP_DOWNLOAD=true`.
  - Added CLI flags `--enable-pdf-browser`, `--disable-pdf-browser`, and `--pdf-browser-status`, plus a toggle inside the manager's **Features & Modes** screen.

### Verified
- Live Windows detached lifecycle test on `Windows-PC` (`--detach` → `--status` → `--logs` → `--stop` → `--status`).
- `23/23` automated unit tests across `lab-mode.test.mjs`, `detach.test.mjs`, and `manager.test.mjs` (plus `59/59` existing core/CLI tests).

## [3.0.0] - 2026-12-05

Unified CLI (`brc`) and interactive terminal management release for `@belboy47/brc-agent`.

### Breaking Changes & Migration
- **Unified `brc` executable**: Replaced `brc-agent` and `brc-lab-agent` with a single public CLI entry point: `brc`.
  - Update scripts and launch commands from `brc-lab-agent` / `brc-agent` to `brc`.
  - Existing `~/.brc/credentials.json` and `~/.brc/config.json` files remain compatible.
  - `brc --stop` and `brc --status` recognize legacy v2.0.18 detached process records (`brc-lab-agent` / `brc-agent`) so upgrades do not leave orphaned running processes.

### Added
- **Interactive BRC Manager (`packages/agent/src/manager.ts`)**:
  - Running `brc` with no arguments in an interactive TTY opens the terminal manager displaying installed version, running/stopped state, PID & uptime, observable relay connection state, device name, relay URL, active vs. saved permission profile, and execution mode.
  - Full 12-action menu: Start agent, Stop agent, Restart agent, Detailed status, Configure relay & device name, Manage permitted directories, Manage permissions, Configure execution preferences, View redacted logs, Check for and install npm updates, Stop agent & exit, and Exit leaving running agent unaffected.
  - Agents launched through the manager default to `--detach` on Linux (completing interactive pairing/authorization before detaching) and foreground mode on unsupported platforms, without creating boot services.
- **Persistent local configuration (`packages/agent/src/runtime/manager-config.ts`)**:
  - Stores reusable local preferences (`relayUrl`, `deviceName`, `permissionProfile`, `authorizedCapabilities`, `openBrowser`, `enablePlugins`, `detachByDefault`) inside the existing `~/.brc/config.json` with atomic `0700`/`0600` writes, input validation, and corrupt-file recovery.
- **Scoped local permission management (`packages/agent/src/runtime/permissions.ts`)**:
  - Supports `standard`, `lab-networking`, and `custom` profiles plus explicit local authorization/revocation of scoped capability groups (`networking-firewall`, `system-services`, `storage-mounts`, `user-accounts`, `power-control`, `windows-admin`) with fresh local confirmation and controlled restart prompts.
  - Exposed `permissionProfile` and `authorizedCapabilities` in `get_config`.
- **Permitted directory manager (`packages/agent/src/runtime/directories.ts`)**:
  - Dedicated submenu for listing, adding, removing, and resetting `allowedDirectories` with path existence, directory-type, and symlink real-path validation, clearly distinguishing BRC scope from OS file permissions.
- **Operator-approved update management (`packages/agent/src/runtime/updater.ts`)**:
  - Checks `@belboy47/brc-agent` on npm, displays installed vs. available versions, stops any running detached agent safely before updating with `PUPPETEER_SKIP_DOWNLOAD=true`, never silently restarts with elevated permissions, and provides manual recovery commands on failure.
- **Additional manual CLI flags**:
  - Added `--restart` (stops and relaunches detached agent preserving configuration/authorization) and `--version` / `-v`.
- **Automated test coverage (`packages/agent/test/manager.test.mjs`)**:
  - Added 9 comprehensive test suites covering unified `brc` packaging, `--version`/`--help`, config persistence & corrupt-JSON recovery, scoped permission overlays, directory validation, default detached vs. foreground launch args, updater logic, v2.0.18 backward migration, and end-to-end scripted interactive manager navigation.

### Security & Authorization
- Remote MCP callers remain strictly blocked from modifying `blockedCommands`, `allowedDirectories`, `managerPreferences`, `executionMode`, or `authorizedCapabilities`.
- Temporary `--lab-mode` overlays are never persisted to `config.json`.
- Detached worker handoff verification, secret redaction, and Linux `/proc/<pid>/stat` PID-reuse protection remain enforced.

### Known Limitations
- Live Linux host acceptance tests (SSH disconnect survival, live Linux root `iptables`/`ip6tables`/`nft`/`ip`/`tc` mutations, and clean Linux Node.js 24 upgrade from `2.0.18` → `3.0.0`) require an online Linux test machine and were not executed in this Windows-only build environment.
- `--detach` and `--lab-mode` remain Linux-only.

## [2.0.18] - 2026-12-05

First regular public release of `@belboy47/brc-agent` from the owner-controlled repository (`https://github.com/Belboy47/better-remote-commander`), superseding the experimental `2.0.17-lab.1` prerelease.

### Added
- Extended Linux `--lab-mode` networking & firewall authorization (`iptables`, `ip6tables`, `iptables-save/restore`, `ip6tables-save/restore`, `nft`, `ufw`, `firewalld`, `firewall-cmd`, `ip`, `tc`, `wg`, `wg-quick`, `iperf3`, `tcpdump`, `ping`, `mtr`, `ss`, etc.).
- Linux detached execution (`--detach`) and lifecycle commands (`--status`, `--stop`, `--logs [--lines N]`).
- Remote privilege-elevation protection blocking remote `set_config_value` mutations of `blockedCommands` and `allowedDirectories`.
- Rewrote `README.md`, updated `packages/agent/README.md`, and hardened `.github/workflows/release.yml` to manual `workflow_dispatch` scoped strictly to `@belboy47/brc-agent`.

## [2.0.17-lab.1] - 2026-11-17

- Initial experimental scoped npm release (`@belboy47/brc-agent`, executable `brc-lab-agent`) based on upstream `v2.0.17` (`aee7115`), adding initial `--lab-mode` temporary `/` filesystem scope on Linux root.
