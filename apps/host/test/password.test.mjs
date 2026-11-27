import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import superjson from 'superjson';
import WebSocket from 'ws';
import { passwordChangedCloseCode } from '../dist/protocol.js';

test('password rotation revokes other clients and survives Host restart', { timeout: 10_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'orbit-password-'));
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));

  let host;
  const clients = new Set();
  const url = `ws://127.0.0.1:${port}/orbit?connectionParams=1`;
  async function start() {
    host = spawn(process.execPath, [fileURLToPath(new URL('../dist/index.js', import.meta.url))], {
      env: {
        ...process.env, ORBIT_DATA_DIR: dataDir, ORBIT_WORKSPACE_ROOT: dataDir, ORBIT_PORT: String(port),
        ORBIT_BIND_ADDRESS: '127.0.0.1', ORBIT_PASSWORD: '', ORBIT_TLS_CERT: '', ORBIT_TLS_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await Promise.race([
      once(host.stdout, 'data').then(([chunk]) => assert.match(String(chunk), /Orbit Host listening/)),
      once(host, 'exit').then(([code]) => assert.fail(`Host exited before listening: ${code}`)),
    ]);
  }

  async function stop() {
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, 'exit');
    host.kill();
    await exited;
  }

  async function connect(password, origin = 'http://127.0.0.1:1420') {
    const socket = new WebSocket(url, { origin });
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    socket.on('error', () => {});
    await once(socket, 'open');
    socket.send(JSON.stringify({ method: 'connectionParams', data: { password } }));
    let id = 0;
    return {
      socket,
      async call(method, path, input) {
        const requestId = ++id;
        const messages = onMessage(socket, requestId);
        socket.send(JSON.stringify({ id: requestId, method, params: { path, input: superjson.serialize(input) } }));
        return messages;
      },
    };
  }

  try {
    await start();
    await assert.rejects(connect('1234', 'https://untrusted.example'), /403|401/);
    const owner = await connect('1234');
    const second = await connect('1234');
    const wrong = await connect('wrong-password');
    assert.equal((await wrong.call('query', 'health')).error.json.data.code, 'UNAUTHORIZED');
    assert.equal((await owner.call('query', 'health')).result.data.json.passwordMinLength, 4);
    assert.ok((await second.call('query', 'health')).result);
    assert.equal((await owner.call('mutation', 'changePassword', { password: 'abc' })).error.json.data.code, 'BAD_REQUEST');
    const revoked = once(second.socket, 'close');
    const updated = 'new-test-password';
    assert.ok((await owner.call('mutation', 'changePassword', { password: updated })).result);
    assert.equal((await revoked)[0], passwordChangedCloseCode);
    assert.equal((await owner.call('query', 'health')).error.json.data.code, 'UNAUTHORIZED');

    const old = await connect('1234');
    assert.equal((await old.call('query', 'health')).error.json.data.code, 'UNAUTHORIZED');
    const fresh = await connect(updated);
    assert.ok((await fresh.call('query', 'health')).result);
    await stop();
    await start();
    const reconnected = await connect(updated);
    assert.ok((await reconnected.call('query', 'health')).result);
  } finally {
    for (const client of clients) client.terminate();
    await stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

function onMessage(socket, requestId) {
  return new Promise((resolve, reject) => {
    const closed = () => {
      socket.off('message', inspect);
      reject(new Error('Connection closed before replying.'));
    };
    function inspect(raw) {
      const text = String(raw);
      if (text === 'PING') {
        socket.send('PONG');
        return;
      }
      const message = JSON.parse(text);
      if (message.id !== requestId) return;
      socket.off('message', inspect);
      socket.off('close', closed);
      resolve(message);
    }
    socket.once('close', closed);
    socket.on('message', inspect);
  });
}
