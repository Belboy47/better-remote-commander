# Changelog

All notable changes to this independently maintained Better Remote Commander (BRC) project are documented in this file.

## [2.0.18] - 2026-12-05

First regular public release of `@belboy47/brc-agent` from the owner-controlled repository (`https://github.com/Belboy47/better-remote-commander`), superseding the experimental `2.0.17-lab.1` prerelease.

### Added
- **Extended Linux laboratory networking & firewall authorization (`--lab-mode`)**:
  - Locally authorized root `--lab-mode` sessions now permit legitimate Linux firewall and network-engineering commands (`iptables`, `ip6tables`, `iptables-save`, `iptables-restore`, `ip6tables-save`, `ip6tables-restore`, `iptables-nft`, `ip6tables-nft`, `iptables-legacy`, `ip6tables-legacy`, `ebtables`, `arptables`, `nft`, `ufw`, `firewalld`, `firewall-cmd`, `firewall`, `ipset`, `conntrack`, `ip`, `tc`, `ss`, `netstat`, `route`, `ifconfig`, `brctl`, `bridge`, `ethtool`, `sysctl`, `nmcli`, `networkctl`, `resolvectl`, `dhclient`, `arp`, `ndisc6`, `wg`, `wg-quick`, `openvpn`, `ipsec`, `swanctl`, `socat`, `ping`, `ping6`, `traceroute`, `traceroute6`, `tracepath`, `mtr`, `iperf`, `iperf3`, `tcpdump`, `tshark`, `nmap`, `dig`, `nslookup`, `host`, `nc`, `ncat`, `curl`, `wget`, `whois`) via an explicit runtime-only session overlay.
  - Exposed `labCapabilities` in `get_config` so operators and auditing tools can inspect active session capabilities.
- **Linux detached execution (`--detach`) and lifecycle commands**:
  - Added `--detach` on Linux so an authorized agent continues running after SSH disconnection without requiring `tmux`, `screen`, or creating a persistent boot service.
  - Added lifecycle management flags: `--status`, `--stop`, and `--logs [--lines <N>]`.
  - Implemented duplicate-instance prevention, stale PID-record cleanup, Linux `/proc/<pid>/stat` start-ticks + `cmdline` verification against PID reuse, `0700`/`0600` state and log file permissions, secret redaction in logs, startup failure detection, and graceful `SIGTERM` shutdown with verified `SIGKILL` fallback.
- **General executable alias**:
  - Added `brc-agent` as an executable alias alongside `brc-lab-agent` (preserving full backward compatibility for existing scripts and installations).
- **Regression test suite**:
  - Expanded `packages/agent/test/lab-mode.test.mjs` and added `packages/agent/test/detach.test.mjs` covering standard policy enforcement, lab networking authorization, remote privilege-elevation prevention, one-time detach handoff validation, secret redaction, recycled-PID protection, stale-record handling, and lifecycle management.

### Changed
- **Package identity & metadata**:
  - Updated `packages/agent/package.json` to `@belboy47/brc-agent@2.0.18` with repository, homepage, and issues URLs pointing to `https://github.com/Belboy47/better-remote-commander`, `engines.node >= 22.13`, and bundled `LICENSE`, `NOTICE`, and `LICENSE-desktop-commander`.
  - Updated CLI `--help` output and console banners (`consoleBanner` / `connectionPanel`) to reflect `--detach`, lifecycle commands, and authorized lab networking.
- **Release workflow safety**:
  - Converted `.github/workflows/release.yml` to manual `workflow_dispatch` strictly scoped to `@belboy47/brc-agent`, preventing accidental publication of upstream-owned package names (`brc-shared`, `brc-agent`, `brc-relay`).
- **Repository hygiene**:
  - Updated `.gitignore` to exclude local tarball and release-staging directories (`*.tgz`, `release-lab-*/`, `packages/agent/dist-lab/`, `packages/agent/*.tar.gz`).

### Security & Authorization
- **Prevented remote privilege elevation via `set_config_value`**:
  - Remote MCP callers are now blocked from modifying `blockedCommands` or `allowedDirectories` in both standard and lab modes; security policy changes must be made locally by the host operator.
  - `get_config` now marks `blockedCommands` and `allowedDirectories` as `editable: false`.
- **Preserved default protections**:
  - Standard mode continues to enforce `allowedDirectories` and the full `blockedCommands` blocklist (including `iptables` and `firewall`).
  - Lab mode never mutates `config.json`, never modifies firewall/network state on startup, and keeps all unrelated blocked commands (`mkfs`, `format`, `fdisk`, `dd`, `sudo`, `su`, `passwd`, `useradd`, `shutdown`, `reboot`, `poweroff`, `visudo`, etc.) blocked.
- **Detached worker handoff verification**:
  - Detached workers require a short-lived, single-use `0600` local handoff token written by the interactive parent process, preventing unattended scripts from bypassing interactive authorization for `--lab-mode`.
  - Device tokens are never passed in child CLI arguments, state files, or log files.

### Compatibility
- Fully compatible with the existing deployed BRC relay protocol (`brc-shared@2.0.17`); no relay changes or redeployment required.
- Preserves `--relay`, `--name`, `--lab-mode`, `--no-browser`, `--no-plugins`, `--allow-dir`, `--install-service`, `--uninstall-service`, and the `brc-lab-agent` executable.
- `PUPPETEER_SKIP_DOWNLOAD=true npm update -g @belboy47/brc-agent` upgrades directly to `2.0.18` without needing a distribution tag.

### Documentation
- Rewrote root `README.md` with Overview, Vision (implemented vs. future objectives), Architecture (with Mermaid diagram), Linux Node.js 24 LTS + NodeSource APT verification and Windows installation guides, Usage, Security Model, Roadmap, and Attribution/Licensing.
- Updated `packages/agent/README.md` and created this `CHANGELOG.md`.

### Known Limitations
- `--detach` is Linux-only; Windows and macOS continue to use foreground execution or `--install-service`.
- Live Linux SSH-disconnect, live Linux root firewall-mutation, and clean Linux Node.js 24 container/VM install tests require an online Linux host and should be verified on a designated Linux test environment when available.
- Only one detached instance per `BRC_HOME` is supported in this release (use distinct `BRC_HOME` directories for multiple concurrent detached instances).

## [2.0.17-lab.1] - 2026-11-17

- Initial experimental scoped npm release (`@belboy47/brc-agent`, executable `brc-lab-agent`) based on upstream `v2.0.17` (`aee7115`), adding initial `--lab-mode` temporary `/` filesystem scope on Linux root.
