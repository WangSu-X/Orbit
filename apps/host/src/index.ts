import { applyWSSHandler } from '@trpc/server/adapters/ws';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { HostPassword } from './password.js';
import { passwordChangedCloseCode } from './protocol.js';
import { createOrbitRouter } from './router.js';
import { OrbitStore } from './store.js';

process.umask(0o077);
const dataDir = resolve(process.env.ORBIT_DATA_DIR || join(homedir(), '.orbit'));
const workspaceRoot = realpathSync(process.env.ORBIT_WORKSPACE_ROOT || process.cwd());
if (!statSync(workspaceRoot).isDirectory()) throw new Error('ORBIT_WORKSPACE_ROOT 必须是目录。');
const codexSessionScope = process.env.ORBIT_CODEX_SESSION_SCOPE || 'workspace';
if (codexSessionScope !== 'workspace' && codexSessionScope !== 'account') {
  throw new Error('ORBIT_CODEX_SESSION_SCOPE 必须是 workspace 或 account。');
}
const port = Number(process.env.ORBIT_PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ORBIT_PORT 超出有效范围。');

const bind = process.env.ORBIT_BIND_ADDRESS || '127.0.0.1';
const remote = !['127.0.0.1', '::1', 'localhost'].includes(bind);
const cert = process.env.ORBIT_TLS_CERT;
const key = process.env.ORBIT_TLS_KEY;
if (Boolean(cert) !== Boolean(key) || (remote && !cert)) {
  throw new Error('使用远程地址时须配置 ORBIT_TLS_CERT 和 ORBIT_TLS_KEY。');
}
const respond: RequestListener = (_request, response) => { response.writeHead(404).end(); };
const http = cert && key
  ? createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, respond)
  : createServer(respond);

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const store = new OrbitStore(join(dataDir, 'orbit.sqlite'));
const initialPassword = process.env.ORBIT_PASSWORD || undefined;
delete process.env.ORBIT_PASSWORD;
const password = await HostPassword.open(store, initialPassword, remote);
const app = createOrbitRouter({ store, password, workspaceRoot, codexSessionScope, command: process.env.ORBIT_CODEX || 'codex', socket: process.env.ORBIT_CODEX_SOCKET });

const allowedOrigins = new Set([
  'http://127.0.0.1:1420', 'http://localhost:1420', 'http://[::1]:1420',
  'tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost',
  ...(process.env.ORBIT_CLIENT_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean),
]);
const wss = new WebSocketServer({
  server: http, path: '/orbit', maxPayload: 192 * 1024,
  verifyClient: ({ req }: { req: IncomingMessage }) => {
    const origin = req.headers.origin;
    return origin === undefined || allowedOrigins.has(origin);
  },
});
applyWSSHandler({
  wss, router: app.router,
  keepAlive: { enabled: true, pingMs: 15_000, pongWaitMs: 5_000 },
  createContext: ({ info, req, res }) => ({
    password: info.connectionParams?.password,
    source: req.socket.remoteAddress,
    revokeOtherClients() {
      for (const client of wss.clients) {
        if (client !== res) client.close(passwordChangedCloseCode, 'Password changed');
      }
    },
  }),
});
http.listen(port, bind, () => {
  const address = bind.includes(':') ? `[${bind}]` : bind;
  console.log(`Orbit Host listening on ${cert ? 'wss' : 'ws'}://${address}:${port}/orbit`);
  console.log(`Workspace: ${workspaceRoot}`);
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
