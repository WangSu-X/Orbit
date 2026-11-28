import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { HostPassword } from '../dist/password.js';
import { createOrbitRouter } from '../dist/router.js';
import { OrbitStore } from '../dist/store.js';

test('Host reuses Codex across conversations and recovers threads after disconnects', { timeout: 10_000 }, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'orbit-')));
  const workspaceRoot = join(dir, 'workspace');
  const otherWorkspace = join(workspaceRoot, 'other');
  await mkdir(otherWorkspace, { recursive: true });
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\orbit-' + randomUUID() : join(dir, 'codex.sock');
  const initialPassword = 'mock-password-unused-outside-this-test';
  const dbFile = join(dir, 'orbit.sqlite');
  let initialized = 0;
  let started = 0;
  const resumed = [];
  const turns = new Map();
  const sockets = new Set();
  const fake = createServer((socket) => {
    sockets.add(socket);
    const send = (message) => socket.write(JSON.stringify(message) + '\n');
    const input = createInterface({ input: socket });
    const notify = (method, params) => send({ method, params });
    const timers = new Map();
    const lastTurn = new Map();
    socket.on('close', () => {
      sockets.delete(socket);
      for (const timer of timers.values()) clearTimeout(timer);
    });
    input.on('line', (line) => {
      const request = JSON.parse(line);
      const reply = (result) => send({ id: request.id, result });
      switch (request.method) {
        case 'initialize':
          initialized++;
          reply({});
          break;
        case 'thread/start':
          reply({ thread: { id: `fake-thread-${++started}` } });
          break;
        case 'thread/resume':
          resumed.push({
            threadId: request.params.threadId,
            instructions: request.params.developerInstructions,
            sandbox: request.params.sandbox,
          });
          reply({ thread: { id: request.params.threadId } });
          break;
        case 'turn/start': {
          const { cwd, sandboxPolicy, threadId, input: [{ text }] } = request.params;
          const turnId = `fake-turn-${turns.size + 1}`;
          turns.set(text, { cwd, sandboxPolicy, threadId, turnId, socket });
          const delta = (id, value) => notify('item/agentMessage/delta', { threadId, turnId: id, itemId: 'reply', delta: value });
          const previous = lastTurn.get(threadId);
          lastTurn.set(threadId, turnId);
          if (previous) delta(previous, 'late event from the previous turn');
          if (text === 'Warm') delta(turnId, 'Orbit ');
          reply({ turn: { id: turnId } });
          if (text.startsWith('Hold')) break;
          timers.set(turnId, setTimeout(() => {
            timers.delete(turnId);
            if (text === 'Other') {
              const item = { id: 'other-tool', type: 'mcpToolCall', tool: 'read_fixture' };
              notify('item/started', { threadId, turnId, item });
              notify('item/completed', { threadId, turnId, item: { ...item, status: 'completed' } });
            }
            if (text !== 'Warm') delta(turnId, 'Orbit ');
            delta(turnId, text === 'Hello' ? 'ready' : text);
            notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
          }, 120));
          break;
        }
        case 'turn/interrupt': {
          const { threadId, turnId } = request.params;
          clearTimeout(timers.get(turnId));
          timers.delete(turnId);
          reply({});
          notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } });
          break;
        }
      }
    });
  });
  await new Promise((resolve) => fake.listen(socketPath, resolve));
  let store;
  let app;
  try {
    async function open(fullAccessAgentId) {
      store = new OrbitStore(dbFile);
      const password = await HostPassword.open(store, initialPassword, false);
      app = createOrbitRouter({ store, password, workspaceRoot, fullAccessAgentId, command: '', socket: socketPath });
      return app.router.createCaller({ password: initialPassword });
    }
    async function untilFinished(caller, conversationId, runId) {
      for (let i = 0; i < 240; i++) {
        const snapshot = await caller.chat.snapshot({ conversationId });
        if (snapshot.runs.some((run) => run.id === runId && run.state !== 'running')) return snapshot;
        await wait(10);
      }
      assert.fail('Run did not finish');
    }
    async function untilStarted(text) {
      for (let i = 0; i < 240 && !turns.has(text); i++) await wait(10);
      assert.ok(turns.has(text), `Run did not start: ${text}`);
      return turns.get(text);
    }
    let caller = await open();
    await assert.rejects(app.router.createCaller({ password: 'wrong' }).health(), { code: 'UNAUTHORIZED' });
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

    const { conversationId: other } = await caller.agents.create({
      ...agent, name: 'Other Agent', cwd: otherWorkspace, mode: 'workspace-write',
    });
    function send(text, conversation = conversationId) {
      return caller.chat.send({ conversationId: conversation, clientMessageId: randomUUID(), text });
    }
    const [warm, second] = await Promise.all([send('Warm'), send('Other', other)]);
    const [warmChat, otherChat] = await Promise.all([
      untilFinished(caller, conversationId, warm.runId),
      untilFinished(caller, other, second.runId),
    ]);
    assert.equal(warmChat.messages.at(-1).text, 'Orbit Warm');
    assert.equal(otherChat.messages.at(-1).text, 'Orbit Other');
    assert.deepEqual(warmChat.tools, []);
    assert.deepEqual(otherChat.tools.map(({ label, state }) => ({ label, state })), [
      { label: 'read_fixture', state: 'completed' },
    ]);
    assert.equal(turns.get('Hello').socket, turns.get('Warm').socket);
    assert.equal(turns.get('Hello').threadId, turns.get('Warm').threadId);
    assert.equal(turns.get('Warm').socket, turns.get('Other').socket);
    assert.notEqual(turns.get('Warm').threadId, turns.get('Other').threadId);
    assert.equal(turns.get('Warm').cwd, workspaceRoot);
    assert.equal(turns.get('Warm').sandboxPolicy.type, 'readOnly');
    assert.equal(turns.get('Other').cwd, otherWorkspace);
    assert.deepEqual(turns.get('Other').sandboxPolicy.writableRoots, [otherWorkspace]);
    assert.deepEqual({ initialized, started, resumed }, { initialized: 1, started: 2, resumed: [] });

    const held = await send('Hold other', other);
    await untilStarted('Hold other');
    await caller.agents.update({ ...agent, conversationId, name: 'Updated Codex', instructions: 'new role' });
    assert.ok((await caller.agents.list()).some(({ name }) => name === 'Updated Codex'));
    const changed = await send('New role');
    const updatedChat = await untilFinished(caller, conversationId, changed.runId);
    assert.equal(updatedChat.messages.at(-1).text, 'Orbit New role');
    assert.notEqual(turns.get('New role').socket, turns.get('Hold other').socket);
    assert.deepEqual(resumed, [{ threadId: 'fake-thread-1', instructions: 'new role', sandbox: 'read-only' }]);
    assert.equal((await caller.chat.snapshot({ conversationId: other })).runs.at(-1).state, 'running');
    await caller.chat.cancel({ conversationId, runId: held.runId });
    assert.equal((await caller.chat.snapshot({ conversationId: other })).runs.at(-1).state, 'running');
    await caller.chat.cancel({ conversationId: other, runId: held.runId });
    assert.equal((await untilFinished(caller, other, held.runId)).runs.at(-1).state, 'interrupted');

    await app.stop();
    store.close();
    caller = await open();
    assert.deepEqual(await caller.chat.snapshot({ conversationId }), updatedChat);
    const followup = await send('After restart');
    const reply = await untilFinished(caller, conversationId, followup.runId);
    assert.equal(reply.messages.at(-1).text, 'Orbit After restart');
    assert.equal(initialized, 3);
    assert.equal(started, 2);
    assert.equal(resumed.length, 2);

    const failed = await send('Hold before disconnect');
    const failedOther = await send('Hold other before disconnect', other);
    const [one, two] = await Promise.all([untilStarted('Hold before disconnect'), untilStarted('Hold other before disconnect')]);
    assert.equal(one.socket, two.socket);
    one.socket.destroy();
    assert.equal((await untilFinished(caller, conversationId, failed.runId)).runs.at(-1).state, 'failed');
    assert.equal((await untilFinished(caller, other, failedOther.runId)).runs.at(-1).state, 'failed');
    const recovered = await send('After disconnect');
    assert.equal((await untilFinished(caller, conversationId, recovered.runId)).messages.at(-1).text, 'Orbit After disconnect');
    assert.equal(initialized, 4);
    assert.equal(started, 2);
    assert.deepEqual(resumed.at(-1), { threadId: 'fake-thread-1', instructions: 'new role', sandbox: 'read-only' });

    await app.stop();
    store.close();
    caller = await open(clientAgentId);
    const privileged = await send('Selected agent access');
    await untilFinished(caller, conversationId, privileged.runId);
    assert.equal(turns.get('Selected agent access').sandboxPolicy.type, 'dangerFullAccess');
    assert.deepEqual(turns.get('Other').sandboxPolicy.writableRoots, [otherWorkspace]);
    assert.equal(resumed.at(-1).sandbox, 'danger-full-access');
  } finally {
    await app?.stop();
    store?.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => fake.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
