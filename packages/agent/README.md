# `@belboy47/brc-agent`

Device agent for **Better Remote Commander (BRC)** — an independently maintained remote-execution and infrastructure-management component for AI-assisted engineering, systems administration, and authorized network experimentation.

- **Repository**: [https://github.com/Belboy47/better-remote-commander](https://github.com/Belboy47/better-remote-commander)
- **Executables**: `brc-lab-agent` (primary) and `brc-agent` (alias)
- **Requirements**: Node.js `>=22.13` (Node.js 24 LTS recommended)

## Install & Update

Headless installation (skips Puppeteer browser downloads):

```bash
PUPPETEER_SKIP_DOWNLOAD=true npm install -g @belboy47/brc-agent
```

Update to the latest regular release:

```bash
PUPPETEER_SKIP_DOWNLOAD=true npm update -g @belboy47/brc-agent
```

## Quick Usage

Standard foreground session:

```bash
brc-lab-agent --relay https://relay.example.com --name server-01 --no-browser --no-plugins
```

Linux laboratory networking session (requires `root` and interactive launch):

```bash
sudo brc-lab-agent --relay https://relay.example.com --name lab-node-01 --lab-mode --no-browser --no-plugins
```

Linux detached session (survives SSH disconnect without creating a boot service):

```bash
brc-lab-agent --relay https://relay.example.com --name server-01 --detach --no-browser --no-plugins
brc-lab-agent --status
brc-lab-agent --logs --lines 100
brc-lab-agent --stop
```

## Key Options

| Option / Env | Purpose |
|---|---|
| `--relay <url>` / `BRC_RELAY` | Relay base URL |
| `--name <name>` / `BRC_NAME` | Device name shown to connected clients (default: hostname) |
| `--allow-dir <path>` | Restrict file tools to directory (repeatable; persisted) |
| `--lab-mode` | Linux root session: temporary `/` scope + authorized firewall/networking commands |
| `--detach` | Linux: complete local authorization/pairing, then detach from SSH session |
| `--status` / `--stop` / `--logs [--lines N]` | Inspect, gracefully stop, or view redacted logs for a detached agent |
| `--no-browser` | Print pairing URL instead of opening a browser |
| `--no-plugins` / `BRC_PLUGINS=none` | Disable default plugin setup for this run |
| `--install-service` / `--uninstall-service` | Register/remove OS login service (standard mode) |
| `--logout` / `--forget-relay` | Remove saved relay URL and local pairing |
| `--debug` / `BRC_DEBUG=1` | Verbose diagnostic output |
| `BRC_HOME` | Agent state directory (default `~/.brc`) |

## Attribution & License

Independently maintained derivative of [shahidx0x/better-remote-commander](https://github.com/shahidx0x/better-remote-commander), preserving upstream MIT licensing and Desktop Commander MCP attribution. See `LICENSE`, `NOTICE`, and `LICENSE-desktop-commander`.
