import './quiet.js';
import { config } from './config.js';
import { loadMasterKey } from './crypto.js';
import { closeDb, openDb } from './db.js';
import { ensureSetupCode } from './http/admin.js';
import { buildServer } from './http/server.js';
import { runningCount, startJobs, stopJobs } from './jobs.js';
import { startMonitor, stopMonitor } from './monitor.js';
import './ops.js';
import { deliverWebhooks, onRoomEvent, queueAppEvent, syncRooms } from './rooms.js';

loadMasterKey((m) => console.warn(m));
openDb();

const app = await buildServer();
const log = (m: string) => app.log.info(m);

onRoomEvent(queueAppEvent);
ensureSetupCode((m) => app.log.warn(m));
startJobs();
startMonitor(log);
const roomTimer = setInterval(() => void syncRooms().catch((e: Error) => app.log.warn(`room sync: ${e.message}`)), 60_000);
const hookTimer = setInterval(() => void deliverWebhooks().catch((e: Error) => app.log.warn(`webhooks: ${e.message}`)), 2000);

await app.listen({ port: config.port, host: config.host });
log(`PartyRTC Cloud on ${config.publicUrl} (listening ${config.host}:${config.port})`);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`${signal}: stopping`);
  clearInterval(roomTimer);
  clearInterval(hookTimer);
  stopMonitor();
  if (runningCount() > 0) log(`${runningCount()} job(s) running: they are cancelled and can be started again`);
  stopJobs();
  await app.close();
  closeDb();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
