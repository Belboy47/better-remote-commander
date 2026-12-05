# `@belboy47/brc-agent`

Unified CLI and interactive manager (`brc`) for **Better Remote Commander (BRC)** — an independently maintained remote-execution and infrastructure-management component for AI-assisted engineering, systems administration, and authorized network experimentation.

- **Repository**: [https://github.com/Belboy47/better-remote-commander](https://github.com/Belboy47/better-remote-commander)
- **Executable**: `brc` *(replaces `brc-agent` and `brc-lab-agent` in v3.0.0)*
- **Requirements**: Node.js `>=22.13` (Node.js 24 LTS recommended)

## Install & Update

```bash
# Headless install (skips Puppeteer browser download)
PUPPETEER_SKIP_DOWNLOAD=true npm install -g @belboy47/brc-agent

# Update existing installation
PUPPETEER_SKIP_DOWNLOAD=true npm update -g @belboy47/brc-agent
```

## Quick Usage

Open the interactive manager (in a TTY):

```bash
brc
```

Run directly via manual CLI flags:

```bash
# Standard foreground session
brc --relay https://relay.example.com --name server-01 --no-browser --no-plugins

# Linux laboratory networking + detached session
sudo brc --relay https://relay.example.com --name lab-node-01 --lab-mode --detach --no-browser --no-plugins

# Lifecycle commands
brc --status
brc --logs --lines 100
brc --restart
brc --stop
brc --version
```

## Migration from v2.x

v3.0.0 replaces `brc-agent` and `brc-lab-agent` with the single `brc` executable. Existing `~/.brc/credentials.json` and `~/.brc/config.json` files are preserved, and `brc --stop` recognizes and cleanly stops legacy v2.0.18 detached processes.

## Attribution & License

Independently maintained derivative of [shahidx0x/better-remote-commander](https://github.com/shahidx0x/better-remote-commander), preserving upstream MIT licensing and Desktop Commander MCP attribution. See `LICENSE`, `NOTICE`, and `LICENSE-desktop-commander`.
