# `@belboy47/brc-agent`

Unified cross-platform CLI and interactive manager (`brc`) for **Better Remote Commander (BRC)** — an independently maintained remote-execution and infrastructure-management component for AI-assisted engineering, systems administration, and authorized network experimentation on **Linux and Windows**.

- **Repository**: [https://github.com/Belboy47/better-remote-commander](https://github.com/Belboy47/better-remote-commander)
- **Executable**: `brc`
- **Requirements**: Node.js `>=22.13` (Node.js 24 LTS recommended)

## Install & Update

No Puppeteer/Chromium browser is downloaded during installation:

```bash
npm install -g @belboy47/brc-agent
```

Update to the latest version:

```bash
npm update -g @belboy47/brc-agent
```

## Quick Usage

Open the interactive manager (in a TTY):

```bash
brc
```

Run directly via manual CLI flags (Linux & Windows):

```bash
# Standard detached session (survives terminal/SSH close)
brc --relay https://relay.example.com --name server-01 --no-browser --no-plugins --detach

# Laboratory networking + detached session (Linux root or Windows Administrator)
sudo brc --relay https://relay.example.com --name lab-node-01 --lab-mode --detach --no-browser --no-plugins

# Lifecycle & diagnostics
brc --status
brc --logs --lines 100
brc --restart
brc --stop
brc --version

# Optional PDF browser extension (md-to-pdf / Chromium) — on demand only
brc --enable-pdf-browser
brc --disable-pdf-browser
brc --pdf-browser-status
```

## Attribution & License

Independently maintained derivative of [shahidx0x/better-remote-commander](https://github.com/shahidx0x/better-remote-commander), preserving upstream MIT licensing and Desktop Commander MCP attribution. See `LICENSE`, `NOTICE`, and `LICENSE-desktop-commander`.
