# cPanel / LiteSpeed deployment baseline

This directory preserves the production startup wrapper and npm dependency lock for BRC relay 2.0.17, recovered from an existing hosting deployment. It is a deployment reference, not a second copy of the server source.

- Relay and shared TypeScript source: `packages/relay` and `packages/shared`.
- Deployed packages: `brc-relay@2.0.17` and `brc-shared@2.0.17`.
- Verified against local compiled artifacts at repository commit `3633fc21a1d70b0b1285daea7e4d192d93ebfaf5`: all 29 relay and 4 shared JavaScript files were byte-identical.
- `deployed-js.sha256` records SHA-256 hashes of those deployed JavaScript files, with paths relative to the application root after dependency installation.

## Deployment

Use a supported Node.js version in the hosting application's Node.js environment. Install locked dependencies with `npm ci` in the application root (do not run this in the monorepo root). Configure `app.js` as the application startup file. The wrapper deliberately calls `relay.http.listen()` without an explicit port for hosting-managed startup.

Set environment variables privately using the hosting control panel, including `PUBLIC_URL`, `BRC_ADMIN_PASSWORD` and a randomly generated `BRC_SESSION_SECRET` of at least 32 characters. Configure `BRC_ADMIN_USER`, `TRUST_PROXY` and `BRC_DB` as appropriate for the environment; see the repository root `.env.example` and relay documentation. Keep the SQLite database outside public web access, with persistent storage and restricted permissions.

After deployment, verify the health endpoint, authentication and an authorized device connection. This snapshot was not redeployed or runtime-tested during recovery.

## Privacy and scope

Only the inspected startup wrapper, npm manifests, this documentation, ignore rules and artifact hashes are included. Production database files (including WAL/SHM), logs, credentials, temporary files, old diagnostic scripts and installed dependencies are intentionally excluded. The original archive is retained privately.
