import { createApp } from './app.js';
import { loadConfig } from './config.js';

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const app = createApp(loadConfig(process.env, log), log);
let stopping = false;

function shutdown(code: number): void {
  if (stopping) return;
  stopping = true;
  log('shutting down');
  void app
    .stop()
    .catch(() => log('shutdown failed'))
    .finally(() => process.exit(code));
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

try {
  // 78 marks a fatal gateway close (rejected token or intents). The Docker entrypoint stays up on it instead of reconnecting.
  await app.start(() => shutdown(78));
  if (!stopping) log('bridge running');
} catch {
  if (!stopping) log('bridge startup failed');
  shutdown(1);
}
