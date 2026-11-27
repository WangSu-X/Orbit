import { applyWSSHandler } from '@trpc/server/adapters/ws';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { createOrbitRouter } from './router.js';
import { OrbitStore } from './store.js';

process.umask(0o077);
const dataDir = resolve(process.env.ORBIT_DATA_DIR || join(homedir(), '.orbit'));
const workspaceRoot = realpathSync(process.env.ORBIT_WORKSPACE_ROOT || process.cwd());
if (!statSync(workspaceRoot).isDirectory()) throw new Error('ORBIT_WORKSPACE_ROOT 必须是目录。');
const port = Number(process.env.ORBIT_PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ORBIT_PORT 超出有效范围。');

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const tokenPath = join(dataDir, 'token');
let token = process.env.ORBIT_HOST_TOKEN;
if (!token) {
  try { writeFileSync(tokenPath, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  token = readFileSync(tokenPath, 'utf8').trim();
}
if (Buffer.byteLength(token) < 32) throw new Error('Host 令牌至少需要 32 字节。');

const store = new OrbitStore(join(dataDir, 'orbit.sqlite'));
const app = createOrbitRouter({ store, token, workspaceRoot, command: process.env.ORBIT_CODEX || 'codex', socket: process.env.ORBIT_CODEX_SOCKET });
const http = createServer((_request, response) => { response.writeHead(404).end(); });
const wss = new WebSocketServer({ server: http, path: '/orbit', maxPayload: 192 * 1024 });
applyWSSHandler({
  wss, router: app.router,
  keepAlive: { enabled: true, pingMs: 15_000, pongWaitMs: 5_000 },
  createContext: ({ info }) => ({ token: info.connectionParams?.token }),
});
http.listen(port, '127.0.0.1', () => {
  console.log(`Orbit Host listening on 127.0.0.1:${port}/orbit`);
  console.log(`Workspace: ${workspaceRoot}`);
  if (!process.env.ORBIT_HOST_TOKEN) console.log(`Client token file: ${tokenPath}`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const client of wss.clients) client.terminate();
  wss.close();
  http.close();
  void app.stop().finally(() => store.close());
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
