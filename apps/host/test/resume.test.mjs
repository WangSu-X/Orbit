import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createOrbitRouter } from '../dist/router.js';
import { OrbitStore } from '../dist/store.js';

test('accepted messages survive a disconnect and reuse their Codex thread after Host restart', { timeout: 10_000 }, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'orbit-')));
  const workspaceRoot = join(dir, 'workspace');
  await mkdir(workspaceRoot);
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\orbit-' + randomUUID() : join(dir, 'codex.sock');
  const token = 'mock-credential-unused-outside-this-test';
  const dbFile = join(dir, 'orbit.sqlite');
  let started = 0;
  let resumed = 0;
  let turns = 0;
  const fake = createServer((socket) => {
    const send = (message) => socket.write(JSON.stringify(message) + '\n');
    const input = createInterface({ input: socket });
    const notify = (method, params) => send({ method, params: { threadId: 'fake-thread', ...params } });
    let result;
    socket.on('close', () => clearTimeout(result));
    input.on('line', (line) => {
      const request = JSON.parse(line);
      switch (request.method) {
        case 'initialize':
          send({ id: request.id, result: {} });
          break;
        case 'thread/start':
        case 'thread/resume':
          if (request.method === 'thread/start') started++;
          else resumed++;
          send({ id: request.id, result: { thread: { id: 'fake-thread' } } });
          break;
        case 'turn/start':
          turns++;
          send({ id: request.id, result: { turn: { id: 'fake-turn' } } });
          result = setTimeout(() => {
            notify('item/agentMessage/delta', { itemId: 'reply', delta: 'Orbit ' });
            notify('item/agentMessage/delta', { itemId: 'reply', delta: 'ready' });
            notify('turn/completed', { turn: { status: 'completed' } });
          }, 120);
          break;
        case 'turn/interrupt':
          clearTimeout(result);
          send({ id: request.id, result: {} });
          notify('turn/completed', { turn: { status: 'interrupted' } });
      }
    });
  });
  await new Promise((resolve) => fake.listen(socketPath, resolve));
  let store;
  let app;
  try {
    function open() {
      store = new OrbitStore(dbFile);
      app = createOrbitRouter({ store, token, workspaceRoot, command: '', socket: socketPath });
      return app.router.createCaller({ token });
    }
    async function untilFinished(caller, conversationId, runId) {
      for (let i = 0; i < 240; i++) {
        const snapshot = await caller.chat.snapshot({ conversationId });
        if (snapshot.runs.some((run) => run.id === runId && run.state !== 'running')) return snapshot;
        await wait(10);
      }
      assert.fail('Run did not finish');
    }
    let caller = open();
    await assert.rejects(app.router.createCaller({ token: 'wrong' }).health(), { code: 'UNAUTHORIZED' });
    const agent = { name: 'Codex', cwd: '', instructions: '', mode: 'read-only' };
    await assert.rejects(caller.agents.create({ ...agent, cwd: '..' }), { code: 'BAD_REQUEST' });
    const clientAgentId = randomUUID();
    const { conversationId } = await caller.agents.create({ ...agent, clientAgentId, backend: 'codex' });
    assert.equal((await caller.agents.create({ ...agent, clientAgentId })).conversationId, conversationId);
    assert.equal((await caller.agents.list()).length, 1);
    const input = { conversationId, clientMessageId: randomUUID(), text: 'Hello' };
    const { runId } = await caller.chat.send(input);
    await assert.rejects(caller.agents.update({ ...agent, conversationId, instructions: 'new role' }), { code: 'CONFLICT' });
    const cursor = (await caller.chat.snapshot({ conversationId })).lastSeq;
    assert.equal((await caller.chat.send(input)).runId, runId);
    const snapshot = await untilFinished(caller, conversationId, runId);
    assert.equal(snapshot.messages.length, 2);
    assert.equal(snapshot.messages[1].text, 'Orbit ready');
    assert.deepEqual(store.after(conversationId, cursor).map((event) => event.data.type), ['delta', 'delta', 'run']);
    await caller.agents.update({ ...agent, conversationId, name: 'Updated Codex', instructions: 'new role' });
    assert.equal((await caller.agents.list())[0].name, 'Updated Codex');
    await app.stop();
    store.close();
    caller = open();
    assert.deepEqual(await caller.chat.snapshot({ conversationId }), snapshot);
    const followup = await caller.chat.send({ ...input, clientMessageId: randomUUID() });
    const reply = await untilFinished(caller, conversationId, followup.runId);
    assert.equal(reply.messages[3].text, 'Orbit ready');
    assert.deepEqual({ started, resumed }, { started: 1, resumed: 1 });
    const interrupted = await caller.chat.send({ ...input, clientMessageId: randomUUID() });
    while (turns < 3) await wait(5);
    await caller.chat.cancel({ conversationId, runId: interrupted.runId });
    const cancelled = await untilFinished(caller, conversationId, interrupted.runId);
    assert.equal(cancelled.runs.find((run) => run.id === interrupted.runId).state, 'interrupted');
  } finally {
    await app?.stop();
    store?.close();
    await new Promise((resolve) => fake.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
