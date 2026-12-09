import './quiet.js';
import http from 'node:http';
import { Server } from 'socket.io';
import { config } from './config.js';
import { handleHttp } from './http.js';
import { log } from './logger.js';
import { allRooms } from './rooms.js';
import { attachSignaling } from './signaling.js';
import { startMetrics } from './metrics.js';
import { store } from './store.js';
import { closeWorkers, onWorkerReplaced, startWorkers } from './workers.js';

store.closeDangling(Date.now());
await startWorkers();
// A crashed CPU core: close only its rooms; the phones rejoin on the restarted worker.
onWorkerReplaced((index) => {
  for (const room of allRooms()) if (room.workerIndexes().includes(index)) room.close('server_restart');
});
startMetrics();

const server = http.createServer((req, res) => void handleHttp(req, res));
const io = new Server(server, {
  cors: { origin: config.corsOrigin },
  // Detect dead mobile connections within ~15s so seats are released promptly.
  pingInterval: 10_000,
  pingTimeout: 5_000,
  maxHttpBufferSize: 256 * 1024,
});
attachSignaling(io);

server.listen(config.port, config.host, () => {
  log.info('partyrtc server listening', { host: config.host, port: config.port, devTokens: config.devTokens });
  if (config.devTokens) log.warn('DEV_TOKENS is on: anyone can mint tokens. Turn it off in production.');
  if (config.adminPassword) log.info(`dashboard: http://localhost:${config.port}/dashboard/`);
});

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info('shutting down', { signal });
  for (const room of allRooms()) room.close('server_restart');
  await new Promise((r) => setTimeout(r, 300));
  io.close();
  await closeWorkers();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('uncaughtException', (err) => log.error('uncaught exception', { err: String(err), stack: err.stack }));
process.on('unhandledRejection', (err) => log.error('unhandled rejection', { err: String(err) }));
