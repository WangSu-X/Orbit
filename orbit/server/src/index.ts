import { X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { applyWSSHandler } from '@trpc/server/adapters/ws';
import { WebSocketServer } from 'ws';
import { z } from 'zod';

import { isPrivateIpv4, readLanTls } from './lan-tls.js';
import { HostPassword } from './password.js';
import { passwordChangedCloseCode } from './protocol.js';
import { createOrbitRouter } from './router.js';
import { OrbitStore } from './store.js';

process.umask(0o077);
const dataDir = resolve(process.env.ORBIT_DATA_DIR || join(homedir(), '.orbit'));
const workspaceRoot = realpathSync(process.env.ORBIT_WORKSPACE_ROOT || process.cwd());
if (!statSync(workspaceRoot).isDirectory()) throw new Error('ORBIT_WORKSPACE_ROOT 必须是目录。');
const sessionRoots = z.array(z.string().min(1)).parse(JSON.parse(process.env.ORBIT_CODEX_SESSION_ROOTS ?? '[]'))
  .map((path) => {
    const directory = realpathSync(path);
    if (!statSync(directory).isDirectory()) throw new Error(`额外会话目录必须是目录：${path}`);
    return directory;
  });
const codexSessionScope = process.env.ORBIT_CODEX_SESSION_SCOPE || 'workspace';
const fullAccessAgentId = z.uuid().optional().parse(process.env.ORBIT_FULL_ACCESS_AGENT_ID);
if (codexSessionScope !== 'workspace' && codexSessionScope !== 'account') {
  throw new Error('ORBIT_CODEX_SESSION_SCOPE 必须是 workspace 或 account。');
}
const port = Number(process.env.ORBIT_PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ORBIT_PORT 超出有效范围。');

const bind = process.env.ORBIT_BIND_ADDRESS || '127.0.0.1';
const remote = !['127.0.0.1', '::1', 'localhost'].includes(bind);
const isLan = process.env.ORBIT_LAN === '1';
if (isLan && !isPrivateIpv4(bind)) {
  throw new Error('局域网模式需要将 ORBIT_BIND_ADDRESS 设为本机的私有 IPv4 地址。');
}
const cert = process.env.ORBIT_TLS_CERT;
const key = process.env.ORBIT_TLS_KEY;
if (Boolean(cert) !== Boolean(key) || (remote && !isLan && !cert)) {
  throw new Error('使用远程地址时须配置 ORBIT_TLS_CERT 和 ORBIT_TLS_KEY。');
}

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const store = new OrbitStore(join(dataDir, 'orbit.sqlite'));
const fullAccessAgent = fullAccessAgentId && store.agentById(fullAccessAgentId);
if (fullAccessAgentId && !fullAccessAgent) throw new Error('ORBIT_FULL_ACCESS_AGENT_ID 指定的 Agent 不存在。');
const initialPassword = process.env.ORBIT_PASSWORD || (isLan ? '123456' : '1234');
delete process.env.ORBIT_PASSWORD;
const tls = cert && key ? { cert: readFileSync(cert), key: readFileSync(key) } : isLan ? readLanTls(dataDir) : undefined;
const password = await HostPassword.open(store, initialPassword, isLan ? 6 : remote ? 12 : 4);
const respond: RequestListener = (_request, response) => { response.writeHead(404).end(); };
const http = tls ? createHttpsServer(tls, respond) : createServer(respond);
const app = createOrbitRouter({ store, password, workspaceRoot, sessionRoots, codexSessionScope, fullAccessAgentId, command: process.env.ORBIT_CODEX || 'codex', socket: process.env.ORBIT_CODEX_SOCKET });

const allowedOrigins = new Set([
  'http://127.0.0.1:1420', 'http://localhost:1420', 'http://[::1]:1420',
  'tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost',
  ...(process.env.ORBIT_CLIENT_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean),
]);
const wss = new WebSocketServer({
  server: http, path: '/orbit', maxPayload: 192 * 1024,
  verifyClient: ({ req }: { req: IncomingMessage }) => {
    if (isLan && !isPrivateIpv4(req.socket.remoteAddress || '')) return false;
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
  console.log(`Orbit Host listening on ${tls ? 'wss' : 'ws'}://${address}:${port}/orbit`);
  if (tls) console.log(`SHA-256 指纹: ${new X509Certificate(tls.cert).fingerprint256.replaceAll(':', '')}`);
  console.log(`Workspace: ${workspaceRoot}`);
  if (fullAccessAgent) console.log(`完整权限 Agent: ${fullAccessAgent.name} (${fullAccessAgent.id})`);
  for (const directory of sessionRoots) console.log(`Session workspace: ${directory}`);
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
