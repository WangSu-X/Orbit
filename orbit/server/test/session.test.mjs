import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { HostPassword } from '../dist/password.js';
import { createOrbitRouter } from '../dist/router.js';
import { OrbitStore } from '../dist/store.js';

function nativeTurn(number, status = 'completed') {
  return {
    id: `external-${number}`, startedAt: 1_700_000_000 + number, status,
    items: [
      { id: `user-${number}`, type: 'userMessage', content: [{ type: 'text', text: `Question ${number}` }] },
      ...(status === 'completed' ? [
        { id: `answer-${number}`, type: 'agentMessage', text: `Answer ${number}` },
        { id: `tool-${number}`, type: 'mcpToolCall', tool: 'demo', status: 'completed' },
      ] : []),
    ],
  };
}

test('Session history pages by visible messages, shares an attached thread, and preserves live Orbit turns', { timeout: 10_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orbit-session-')));
  const extraRoot = await realpath(await mkdtemp(join(tmpdir(), 'orbit-extra-session-')));
  const extraProject = join(extraRoot, 'project');
  await mkdir(extraProject);
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\orbit-' + randomUUID() : join(root, 'codex.sock');
  const native = Array.from({ length: 12 }, (_, i) => nativeTurn(i + 1)).reverse();
  const thread = { id: 'external', name: 'Existing Codex session', cwd: root, updatedAt: 1_700_000_012 };
  const otherThread = { id: 'private', name: 'Outside the Host workspace', cwd: tmpdir() };
  const missingThread = { id: 'moved', name: 'Historical working directory', cwd: join(root, 'missing') };
  const extraThread = { id: 'extra-project', name: 'Additional project session', cwd: extraProject };
  const allThreads = [thread, otherThread, missingThread, extraThread];
  const listRequests = [];
  const pageRequests = [];
  const turnRequests = [];
  let lastLiveTurn;
  const sockets = new Set();
  const fake = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const send = (message) => socket.write(JSON.stringify(message) + '\n');
    createInterface({ input: socket }).on('line', (line) => {
      const request = JSON.parse(line);
      const { id, params, method } = request;
      const reply = (result) => send({ id, result });
      if (method === 'initialize') reply({});
      if (method === 'thread/list') {
        listRequests.push(params);
        reply({ data: allThreads, nextCursor: null });
      }
      if (method === 'thread/read') reply({ thread: allThreads.find((item) => item.id === params.threadId) });
      if (method === 'thread/resume') reply({ thread: { id: params.threadId } });
      if (method === 'thread/turns/list') {
        pageRequests.push(params.cursor);
        const offset = Number(params.cursor ?? 0);
        const data = native.slice(offset, offset + params.limit);
        reply({ data, nextCursor: offset + params.limit < native.length ? String(offset + params.limit) : null });
      }
      if (method === 'turn/start') {
        turnRequests.push({ threadId: params.threadId, cwd: params.cwd });
        const turn = {
          ...nativeTurn(params.threadId === thread.id ? 14 : 15), startedAt: Math.floor(Date.now() / 1000),
          items: [{ id: 'ours', type: 'agentMessage', text: 'A live answer' }],
        };
        reply({ turn });
        lastLiveTurn = () => {
          native.unshift(turn);
          send({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId: turn.id, itemId: 'ours', delta: 'A live answer' } });
          send({ method: 'turn/completed', params: { threadId: params.threadId, turn } });
        };
      }
    });
  });
  fake.listen(socketPath);
  await once(fake, 'listening');
  const store = new OrbitStore(join(root, 'orbit.sqlite'));
  const password = await HostPassword.open(store, '1234', 4);
  const app = createOrbitRouter({ store, password, workspaceRoot: root, command: '', socket: socketPath });
  try {
    const caller = app.router.createCaller({ password: '1234' });
    const agent = { name: 'Demo', cwd: '', instructions: '', mode: 'read-only' };
    const channel = await caller.agents.create(agent);
    const another = await caller.agents.create({ ...agent, name: 'Another' });
    const base = { conversationId: channel.conversationId };
    const other = { conversationId: another.conversationId };
    const defaultSession = (await caller.sessions.list(base))[0];
    assert.equal(defaultSession.id, base.conversationId);
    const fresh = await caller.sessions.create({ ...base, title: 'Fresh context' });
    assert.equal((await caller.chat.snapshot({ ...base, sessionId: fresh.id })).messages.length, 0);
    assert.deepEqual((await caller.sessions.discover(base)).sessions.map(({ threadId }) => threadId), [thread.id]);
    await assert.rejects(caller.sessions.attach({ ...base, threadId: otherThread.id }), { code: 'NOT_FOUND' });

    const attached = await caller.sessions.attach({ ...base, threadId: thread.id });
    assert.equal(attached.attached, true);
    const session = { ...base, sessionId: attached.id };
    await assert.rejects(caller.chat.snapshot({ ...other, sessionId: attached.id }), { code: 'NOT_FOUND' });
    assert.equal((await caller.sessions.attach({ ...other, threadId: thread.id })).id, attached.id);
    const newest = await caller.chat.snapshot(session);
    assert.equal(newest.messages.length, 10);
    assert.equal(newest.messages[0].text, 'Question 8');
    assert.equal(newest.messages.at(-1).text, 'Answer 12');
    assert.deepEqual(pageRequests, [null]);
    assert.equal(newest.tools.length, 5);
    const older = await caller.chat.snapshot({ ...session, before: newest.before });
    assert.equal(older.messages.length, 10);
    assert.equal(older.messages[0].text, 'Question 3');
    const oldest = await caller.chat.snapshot({ ...session, before: older.before });
    assert.deepEqual(oldest.messages.map(({ text }) => text), ['Question 1', 'Answer 1', 'Question 2', 'Answer 2']);
    assert.equal(oldest.before, null);
    assert.deepEqual(pageRequests, [null, '10']);

    const message = { ...session, clientMessageId: randomUUID(), text: 'Continue from Orbit' };
    await assert.rejects(caller.chat.send(message), { code: 'PRECONDITION_FAILED' });
    native.unshift(nativeTurn(13, 'inProgress'));
    const observed = await caller.chat.snapshot(session);
    assert.equal(observed.messages.at(-1).text, 'Question 13');
    assert.equal(observed.runs.at(-1).state, 'running');
    await assert.rejects(caller.chat.send({ ...message, continueImported: true }), { code: 'CONFLICT' });
    native[0] = nativeTurn(13);
    assert.equal((await caller.chat.snapshot(session)).messages.at(-1).text, 'Answer 13');

    const { runId } = await caller.chat.send({ ...message, continueImported: true });
    await assert.rejects(caller.agents.remove(base), { code: 'CONFLICT' });
    await assert.rejects(caller.chat.send({
      ...other, sessionId: attached.id, clientMessageId: randomUUID(), text: 'Racing message', continueImported: true,
    }), { code: 'CONFLICT' });
    while (!lastLiveTurn) await wait(5);
    assert.deepEqual(turnRequests[0], { threadId: thread.id, cwd: root });
    lastLiveTurn();
    let final;
    for (let i = 0; i < 100; i++) {
      final = await caller.chat.snapshot(session);
      if (final.runs.some((run) => run.id === runId && run.state === 'completed')) break;
      await wait(10);
    }
    assert.equal(final.messages.filter(({ text }) => text === 'A live answer').length, 1);
    assert.equal(final.messages.at(-1).text, 'A live answer');
    assert.equal((await caller.chat.snapshot({ ...other, sessionId: attached.id })).messages.at(-1).text, 'A live answer');
    assert.equal((await caller.chat.snapshot(base)).messages.length, 0);
    const anotherRun = store.begin(base.conversationId, fresh.id, message.clientMessageId, 'Same ID in a different Session');
    assert.ok(anotherRun && !anotherRun.duplicate && anotherRun.runId !== runId);
    store.finish(fresh.id, anotherRun.runId, 'completed', null);

    const account = createOrbitRouter({ store, password, workspaceRoot: root, codexSessionScope: 'account', command: '', socket: socketPath });
    try {
      const authorized = account.router.createCaller({ password: '1234' });
      const found = (await authorized.sessions.discover(base)).sessions;
      assert.deepEqual(found.map(({ threadId, canContinue }) => [threadId, canContinue]), [
        [thread.id, true], [otherThread.id, false], [missingThread.id, false], [extraThread.id, false],
      ]);
      assert.deepEqual(listRequests.at(-1).modelProviders, []);
      assert.ok(listRequests.at(-1).sourceKinds.includes('cli'));
      for (const threadId of [otherThread.id, missingThread.id]) {
        const linked = await authorized.sessions.attach({ ...base, threadId });
        assert.equal(linked.canContinue, false);
        const outside = { ...base, sessionId: linked.id };
        assert.equal((await authorized.chat.snapshot(outside)).messages.length, 10);
        assert.equal((await authorized.sessions.list(base)).find(({ id }) => id === linked.id).canContinue, false);
        await assert.rejects(authorized.chat.send({
          ...outside, text: 'Do not run', clientMessageId: randomUUID(), continueImported: true,
        }), { code: 'FORBIDDEN' });
      }
      await assert.rejects(authorized.agents.create({ ...agent, cwd: tmpdir() }), { code: 'BAD_REQUEST' });
    } finally { await account.stop(); }

    const expanded = createOrbitRouter({ store, password, workspaceRoot: root, sessionRoots: [extraRoot], command: '', socket: socketPath });
    try {
      const allowed = expanded.router.createCaller({ password: '1234' });
      assert.deepEqual((await allowed.sessions.discover(base)).sessions.map(({ threadId }) => threadId), [thread.id, extraThread.id]);
      await assert.rejects(allowed.agents.create({ ...agent, cwd: extraProject }), { code: 'BAD_REQUEST' });
      const extra = await allowed.sessions.attach({ ...base, threadId: extraThread.id });
      assert.equal(extra.canContinue, true);
      const target = { ...base, sessionId: extra.id, clientMessageId: randomUUID(), text: 'Continue extra project', continueImported: true };
      lastLiveTurn = undefined;
      await allowed.chat.send(target);
      for (let i = 0; i < 100 && !lastLiveTurn; i++) await wait(10);
      assert.deepEqual(turnRequests.at(-1), { threadId: extraThread.id, cwd: extraProject });
      assert.ok(lastLiveTurn);
      lastLiveTurn();
      for (let i = 0; i < 100 && store.hasActiveSession(extra.id); i++) await wait(10);
      assert.equal(store.hasActiveSession(extra.id), false);
      extraThread.cwd = otherThread.cwd;
      await assert.rejects(allowed.chat.send({ ...target, clientMessageId: randomUUID() }), { code: 'FORBIDDEN' });
      assert.equal((await caller.sessions.list(base)).find(({ id }) => id === extra.id).canContinue, false);
      await assert.rejects(caller.chat.send({ ...target, clientMessageId: randomUUID() }), { code: 'FORBIDDEN' });
    } finally { await expanded.stop(); }

    await caller.agents.remove(base);
    await caller.agents.remove(base);
    assert.deepEqual((await caller.agents.list()).map(({ id }) => id), [another.id]);
    await assert.rejects(caller.agents.create({ ...agent, clientAgentId: channel.id }), { code: 'NOT_FOUND' });
    await assert.rejects(caller.chat.snapshot(session), { code: 'NOT_FOUND' });
    assert.equal((await caller.chat.snapshot({ ...other, sessionId: attached.id })).messages.at(-1).text, 'A live answer');
  } finally {
    await app.stop();
    store.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => fake.close(resolve));
    await rm(root, { recursive: true, force: true });
    await rm(extraRoot, { recursive: true, force: true });
  }
});

test('legacy channel history and its Codex thread migrate into the default Session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-previous-channel-'));
  const file = join(root, 'orbit.sqlite');
  const previous = new Database(file);
  const id = randomUUID();
  const time = new Date().toISOString();
  previous.exec(`
    CREATE TABLE agents (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, cwd TEXT NOT NULL,
      instructions TEXT NOT NULL, mode TEXT NOT NULL, created_at TEXT NOT NULL, thread_id TEXT);
    CREATE TABLE runs (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, client_message_id TEXT NOT NULL, state TEXT NOT NULL, error TEXT,
      UNIQUE (conversation_id, client_message_id));
    CREATE TABLE messages (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, payload TEXT NOT NULL);
  `);
  previous.prepare("INSERT INTO agents VALUES (?, ?, 'Legacy', ?, '', 'read-only', ?, 'original-thread')").run(randomUUID(), id, root, time);
  previous.prepare("INSERT INTO runs VALUES ('run', ?, 'client', 'completed', NULL)").run(id);
  previous.prepare("INSERT INTO messages VALUES ('message', 'run', 'user', 'existing history', ?)").run(time);
  previous.prepare("INSERT INTO events (conversation_id, payload) VALUES (?, ?)").run(id, '{"type":"run","run":{"id":"run","state":"completed","error":null}}');
  previous.close();
  const store = new OrbitStore(file);
  try {
    assert.equal(store.sessions(id)[0].threadId, 'original-thread');
    assert.equal(store.snapshot(id).messages[0].text, 'existing history');
    assert.equal(store.snapshot(id).lastSeq, 1);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
