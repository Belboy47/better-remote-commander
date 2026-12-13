async function main() {
    process.umask(0o077);

    const { buildRelay, loadConfig } = await import('brc-relay');
    const config = loadConfig();

    if (!config.adminPassword || config.sessionSecret.length < 32) {
        throw new Error('Missing or insufficient authentication configuration');
    }

    const relay = buildRelay(config, (level, message) => console.error(new Date().toISOString(), process.pid, level, message));

    relay.http.listen();
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
