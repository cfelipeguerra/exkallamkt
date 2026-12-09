import { assertProductionConfig, config } from './config.js';
import { openDb } from './db.js';
import { buildApp } from './app.js';
import { startDispatcher } from './dispatcher.js';
import { startMonitor } from './monitor.js';
import { startWebhookSync } from './webhook-sync.js';

assertProductionConfig();
const db = openDb();
const app = await buildApp(db, { logger: true });
const stopDispatcher = startDispatcher(db, config.dispatcherIntervalMs, (m) => app.log.info(m));
const stopSync = startWebhookSync(db, (m) => app.log.info(m));
const stopMonitor = startMonitor(db, (m) => app.log.info(m));

await app.listen({ port: config.port, host: config.host });
app.log.info(`Vendeuzap em ${config.baseUrl}${config.dryRun ? ' (DRY_RUN: eventos não são enviados)' : ''}`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    stopDispatcher();
    stopSync();
    stopMonitor();
    await app.close();
    db.close();
    process.exit(0);
  });
}
