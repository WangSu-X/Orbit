import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { sessionPageSize } from './protocol.js';
import type { Agent, CodexSession, EventData, HistoryCursor, Message, Run, RunState, Session, Timeline, TimelineEvent, Tool } from './protocol.js';
import type { NativeTurn } from './session-history.js';

const sessionFields = 's.id, s.title, s.thread_id AS threadId, s.source, s.cwd, link.attached';
type SessionRow = Omit<Session, 'attached'> & { attached: number };

export interface PasswordRecord {
  salt: string;
  digest: string;
  length: number;
}

export class OrbitStore {
  readonly changes = new EventEmitter();
  private readonly db: Database.Database;
  private readonly ownership: Database.Database;

  constructor(file: string) {
    this.ownership = new Database(file + '.owner', { timeout: 0 });
    try { this.ownership.exec('BEGIN EXCLUSIVE'); }
    catch (error) {
      this.ownership.close();
      throw new Error('该数据目录已被另一 Orbit Host 使用。', { cause: error });
    }
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS host_password (
        id INTEGER PRIMARY KEY CHECK (id = 1), salt TEXT NOT NULL, digest TEXT NOT NULL, length INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, cwd TEXT NOT NULL,
        instructions TEXT NOT NULL, mode TEXT NOT NULL, created_at TEXT NOT NULL, thread_id TEXT
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES agents(conversation_id),
        client_message_id TEXT NOT NULL, state TEXT NOT NULL, error TEXT,
        UNIQUE (conversation_id, client_message_id)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL,
        text TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tools (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), label TEXT NOT NULL, state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_run ON messages(run_id);
      CREATE INDEX IF NOT EXISTS tool_run ON tools(run_id);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES agents(conversation_id),
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversation_events ON events(conversation_id, seq);
    `);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE name = 'deleted_at'").get()) {
      this.db.exec('ALTER TABLE agents ADD COLUMN deleted_at TEXT');
    }
    this.migrateSessions();
    for (const run of this.db.prepare("SELECT id, session_id AS sessionId FROM runs WHERE state = 'running' AND external = 0").all() as { id: string; sessionId: string }[]) {
      this.finish(run.sessionId, run.id, 'interrupted', 'Host 重启时此回合仍在执行。');
    }
  }

  private migrateSessions() {
    this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, thread_id TEXT UNIQUE, source TEXT NOT NULL, cwd TEXT,
          history_ready INTEGER NOT NULL DEFAULT 0, history_cursor TEXT
        );
        CREATE TABLE IF NOT EXISTS channel_sessions (
          conversation_id TEXT NOT NULL REFERENCES agents(conversation_id),
          session_id TEXT NOT NULL REFERENCES sessions(id),
          attached INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (conversation_id, session_id)
        );
      `);
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('channel_sessions') WHERE name = 'attached'").get()) {
        this.db.exec('ALTER TABLE channel_sessions ADD COLUMN attached INTEGER NOT NULL DEFAULT 0');
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'session_id'").get()) {
        this.db.exec(`
          ALTER TABLE runs ADD COLUMN session_id TEXT REFERENCES sessions(id);
          ALTER TABLE runs ADD COLUMN provider_turn_id TEXT;
          ALTER TABLE runs ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE events ADD COLUMN session_id TEXT REFERENCES sessions(id);
          INSERT INTO sessions (id, title, thread_id, source)
            SELECT conversation_id, '默认 Session', thread_id, 'orbit' FROM agents;
          INSERT INTO channel_sessions (conversation_id, session_id) SELECT conversation_id, conversation_id FROM agents;
          UPDATE runs SET session_id = conversation_id;
          UPDATE events SET session_id = conversation_id;
          DROP INDEX IF EXISTS one_active_run;
          CREATE UNIQUE INDEX session_active_run ON runs(session_id) WHERE state = 'running' AND external = 0;
          CREATE UNIQUE INDEX session_provider_turn ON runs(session_id, provider_turn_id) WHERE provider_turn_id IS NOT NULL;
          CREATE INDEX session_events ON events(session_id, seq);
          CREATE INDEX session_runs ON runs(session_id);
        `);
      }
    })();
  }

  password(): PasswordRecord | undefined {
    return this.db.prepare('SELECT salt, digest, length FROM host_password WHERE id = 1').get() as PasswordRecord | undefined;
  }

  savePassword({ salt, digest, length }: PasswordRecord) {
    this.db.prepare('INSERT OR REPLACE INTO host_password VALUES (1, ?, ?, ?)').run(salt, digest, length);
  }

  listAgents(): Agent[] {
    const rows = this.db.prepare(`
      SELECT a.id, a.conversation_id AS conversationId, a.name, a.cwd, a.instructions, a.mode, a.created_at AS createdAt,
        substr(latest.text, 1, 240) AS previewText, latest.created_at AS previewTime
      FROM agents a LEFT JOIN messages latest ON latest.rowid = (
        SELECT m.rowid FROM channel_sessions links
        JOIN runs r ON r.session_id = links.session_id JOIN messages m ON m.run_id = r.id
        WHERE links.conversation_id = a.conversation_id AND trim(m.text) <> ''
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
      )
      WHERE a.deleted_at IS NULL ORDER BY a.created_at DESC
    `).all() as (Agent & { previewText: string | null; previewTime: string | null })[];
    return rows.map(({ previewText, previewTime, ...agent }) => previewTime && previewText
      ? { ...agent, preview: { text: previewText, createdAt: previewTime } } : agent);
  }

  agent(conversationId: string) {
    return this.db.prepare('SELECT id, conversation_id AS conversationId, name, cwd, instructions, mode, created_at AS createdAt FROM agents WHERE conversation_id = ? AND deleted_at IS NULL').get(conversationId) as Agent | undefined;
  }

  agentById(id: string): Agent | undefined {
    return this.db.prepare('SELECT id, conversation_id AS conversationId, name, cwd, instructions, mode, created_at AS createdAt FROM agents WHERE id = ? AND deleted_at IS NULL').get(id) as Agent | undefined;
  }

  createAgent(input: Pick<Agent, 'name' | 'cwd' | 'instructions' | 'mode'>, clientAgentId?: string): Agent {
    const agent = { ...input, id: clientAgentId ?? randomUUID(), conversationId: randomUUID(), createdAt: new Date().toISOString() };
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO agents (id, conversation_id, name, cwd, instructions, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(agent.id, agent.conversationId, agent.name, agent.cwd, agent.instructions, agent.mode, agent.createdAt);
      this.createSession(agent.conversationId, agent.conversationId, '默认 Session');
    })();
    return agent;
  }

  isAgentDeleted(id: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM agents WHERE id = ? AND deleted_at IS NOT NULL').get(id));
  }

  deleteAgent(conversationId: string) {
    this.db.prepare('UPDATE agents SET deleted_at = ? WHERE conversation_id = ? AND deleted_at IS NULL')
      .run(new Date().toISOString(), conversationId);
    for (const { id } of this.sessions(conversationId)) this.changes.emit(id);
  }

  hasActiveRun(conversationId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE conversation_id = ? AND state = 'running' AND external = 0").get(conversationId));
  }

  hasActiveSession(sessionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE session_id = ? AND state = 'running' AND external = 0").get(sessionId));
  }

  hasExternalRun(sessionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE session_id = ? AND state = 'running' AND external = 1").get(sessionId));
  }

  sessions(conversationId: string): Session[] {
    const rows = this.db.prepare(`
      SELECT ${sessionFields} FROM channel_sessions AS link JOIN sessions s ON s.id = link.session_id
      WHERE link.conversation_id = ? ORDER BY link.rowid
    `).all(conversationId) as SessionRow[];
    return rows.map((row) => ({ ...row, attached: Boolean(row.attached) }));
  }

  session(conversationId: string, id: string): Session | undefined {
    const row = this.db.prepare(`
      SELECT ${sessionFields} FROM channel_sessions AS link JOIN sessions s ON s.id = link.session_id
      WHERE link.conversation_id = ? AND s.id = ?
    `).get(conversationId, id) as SessionRow | undefined;
    return row && { ...row, attached: Boolean(row.attached) };
  }

  createSession(conversationId: string, id: string, title: string) {
    return this.db.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO sessions (id, title, source) VALUES (?, ?, 'orbit')").run(id, title);
      this.db.prepare('INSERT OR IGNORE INTO channel_sessions (conversation_id, session_id) VALUES (?, ?)').run(conversationId, id);
      return this.session(conversationId, id)!;
    })();
  }

  attachSession(conversationId: string, thread: CodexSession) {
    return this.db.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO sessions (id, title, thread_id, source, cwd) VALUES (?, ?, ?, 'codex', ?)")
        .run(randomUUID(), thread.title, thread.threadId, thread.cwd);
      this.db.prepare("UPDATE sessions SET cwd = ? WHERE thread_id = ? AND (source = 'codex' OR cwd IS NULL)")
        .run(thread.cwd, thread.threadId);
      const { id } = this.db.prepare('SELECT id FROM sessions WHERE thread_id = ?').get(thread.threadId) as { id: string };
      this.db.prepare('INSERT OR IGNORE INTO channel_sessions (conversation_id, session_id, attached) VALUES (?, ?, 1)').run(conversationId, id);
      return this.session(conversationId, id)!;
    })();
  }

  updateAgent(conversationId: string, input: Pick<Agent, 'name' | 'cwd' | 'instructions' | 'mode'>) {
    this.db.prepare('UPDATE agents SET name = ?, cwd = ?, instructions = ?, mode = ? WHERE conversation_id = ?')
      .run(input.name, input.cwd, input.instructions, input.mode, conversationId);
  }

  saveThread(sessionId: string, threadId: string) {
    this.db.prepare('UPDATE sessions SET thread_id = ? WHERE id = ?').run(threadId, sessionId);
  }

  saveProviderTurn(id: string, turnId: string) {
    this.db.prepare('UPDATE runs SET provider_turn_id = ? WHERE id = ?').run(turnId, id);
  }

  private record(runId: string, event: EventData) {
    this.db.prepare('INSERT INTO events (conversation_id, session_id, payload) SELECT conversation_id, session_id, ? FROM runs WHERE id = ?')
      .run(JSON.stringify(event), runId);
  }

  private messageKey(conversationId: string, sessionId: string, clientMessageId: string) {
    return sessionId === conversationId ? clientMessageId : `${sessionId}:${clientMessageId}`;
  }

  existingRun(conversationId: string, sessionId: string, clientMessageId: string) {
    const run = this.db.prepare('SELECT id FROM runs WHERE conversation_id = ? AND session_id = ? AND client_message_id = ?')
      .get(conversationId, sessionId, this.messageKey(conversationId, sessionId, clientMessageId)) as { id: string } | undefined;
    return run?.id;
  }

  begin(conversationId: string, sessionId: string, clientMessageId: string, text: string) {
    const existing = this.existingRun(conversationId, sessionId, clientMessageId);
    if (existing) return { runId: existing, duplicate: true } as const;
    if (this.hasActiveSession(sessionId)) return null;

    const run: Run = { id: randomUUID(), state: 'running', error: null };
    const createdAt = new Date().toISOString();
    const user: Message = { id: randomUUID(), runId: run.id, role: 'user', text, createdAt };
    const assistant: Message = { id: randomUUID(), runId: run.id, role: 'assistant', text: '', createdAt };
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO runs (id, conversation_id, session_id, client_message_id, state) VALUES (?, ?, ?, ?, ?)')
        .run(run.id, conversationId, sessionId, this.messageKey(conversationId, sessionId, clientMessageId), run.state);
      const insert = this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
      for (const message of [user, assistant]) {
        insert.run(message.id, message.runId, message.role, message.text, message.createdAt);
        this.record(run.id, { type: 'message', message });
      }
      this.record(run.id, { type: 'run', run });
    })();
    this.changes.emit(sessionId);
    return { runId: run.id, assistantId: assistant.id, duplicate: false } as const;
  }

  delta(sessionId: string, runId: string, messageId: string, text: string) {
    if (!text) return;
    this.db.transaction(() => {
      this.db.prepare('UPDATE messages SET text = text || ? WHERE id = ?').run(text, messageId);
      this.record(runId, { type: 'delta', messageId, text });
    })();
    this.changes.emit(sessionId);
  }

  tool(sessionId: string, tool: Tool) {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO tools VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, state = excluded.state')
        .run(tool.id, tool.runId, tool.label, tool.state);
      this.record(tool.runId, { type: 'tool', tool });
    })();
    this.changes.emit(sessionId);
  }

  finish(sessionId: string, id: string, state: RunState, error: string | null) {
    this.db.transaction(() => {
      this.db.prepare('UPDATE runs SET state = ?, error = ? WHERE id = ?').run(state, error, id);
      const tools = this.db.prepare("SELECT id, label FROM tools WHERE run_id = ? AND state = 'running'").all(id) as Pick<Tool, 'id' | 'label'>[];
      this.db.prepare("UPDATE tools SET state = 'failed' WHERE run_id = ? AND state = 'running'").run(id);
      for (const tool of tools) this.record(id, { type: 'tool', tool: { ...tool, runId: id, state: 'failed' } });
      this.record(id, { type: 'run', run: { id, state, error } });
    })();
    this.changes.emit(sessionId);
  }

  activeRun(sessionId: string, id: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE session_id = ? AND id = ? AND state = 'running' AND external = 0")
      .get(sessionId, id));
  }

  snapshot(sessionId: string, before?: HistoryCursor, mayHaveOlder = false): Timeline {
    const rows = this.db.prepare(`
      SELECT m.rowid AS row, m.id, m.run_id AS runId, m.role, m.text, m.created_at AS createdAt
      FROM messages m JOIN runs r ON r.id = m.run_id WHERE r.session_id = ?
      ${before ? 'AND (m.created_at, m.rowid) < (?, ?)' : ''}
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
    `).all(sessionId, ...(before ? [before.time, before.row] : []), sessionPageSize + 1) as (Message & { row: number })[];
    const hasMore = rows.length > sessionPageSize || mayHaveOlder;
    const visible = rows.slice(0, sessionPageSize).reverse();
    const oldest = visible[0];
    const messages = visible.map(({ row: _row, ...message }) => message);
    const ids = [...new Set(messages.map(({ runId }) => runId))];
    const params = ids.map(() => '?').join(', ');
    const runs = ids.length ? this.db.prepare(`SELECT id, state, error, external FROM runs WHERE id IN (${params})`).all(...ids) as (Omit<Run, 'external'> & { external: number })[] : [];
    const orderedRuns = new Map(runs.map(({ external, ...run }) => [run.id, external ? { ...run, external: true } : run]));
    const tools = ids.length ? this.db.prepare(`SELECT id, run_id AS runId, label, state FROM tools WHERE run_id IN (${params}) ORDER BY rowid`).all(...ids) as Tool[] : [];
    const { seq } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE session_id = ?').get(sessionId) as { seq: number };
    return {
      messages,
      runs: ids.map((id) => orderedRuns.get(id)!),
      tools, lastSeq: seq,
      before: hasMore && oldest ? { time: oldest.createdAt, row: oldest.row } : null,
    };
  }

  after(sessionId: string, cursor: number): TimelineEvent[] {
    const rows = this.db.prepare('SELECT seq, payload FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT 256').all(sessionId, cursor) as { seq: number; payload: string }[];
    return rows.map(({ seq, payload }) => ({ seq, data: JSON.parse(payload) as EventData }));
  }

  nativeHistory(sessionId: string) {
    return this.db.prepare('SELECT history_ready AS ready, history_cursor AS cursor FROM sessions WHERE id = ?').get(sessionId) as { ready: number; cursor: string | null };
  }

  oldestNativeMessage(sessionId: string) {
    const row = this.db.prepare(`
      SELECT MIN(m.created_at) AS time FROM messages m JOIN runs r ON r.id = m.run_id
      WHERE r.session_id = ? AND r.external = 1
    `).get(sessionId) as { time: string | null };
    return row.time ? Date.parse(row.time) : Date.now();
  }

  hasProviderTurn(sessionId: string, turnId: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM runs WHERE session_id = ? AND provider_turn_id = ?').get(sessionId, turnId));
  }

  importTurns(conversationId: string, sessionId: string, turns: NativeTurn[], tail?: { cursor: string | null }) {
    this.db.transaction(() => {
      const findRun = this.db.prepare('SELECT id, external FROM runs WHERE session_id = ? AND provider_turn_id = ?');
      const insertRun = this.db.prepare(`
        INSERT INTO runs (id, conversation_id, session_id, client_message_id, state, error, provider_turn_id, external)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      `);
      const updateRun = this.db.prepare('UPDATE runs SET state = ?, error = ? WHERE id = ?');
      const saveMessage = this.db.prepare(`
        INSERT INTO messages VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET text = excluded.text
      `);
      const saveTool = this.db.prepare(`
        INSERT INTO tools VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET label = excluded.label, state = excluded.state
      `);
      for (const turn of turns) {
        const existing = findRun.get(sessionId, turn.id) as { id: string; external: number } | undefined;
        if (existing && !existing.external) continue;
        const runId = existing?.id ?? randomUUID();
        if (existing) updateRun.run(turn.state, turn.error, runId);
        else insertRun.run(runId, conversationId, sessionId, `codex:${sessionId}:${turn.id}`, turn.state, turn.error, turn.id);
        for (const item of turn.messages) {
          saveMessage.run(`${runId}:${item.id}`, runId, item.role, item.text, item.createdAt);
        }
        for (const item of turn.tools) {
          saveTool.run(`${runId}:${item.id}`, runId, item.label, item.state);
        }
      }
      if (tail) this.db.prepare('UPDATE sessions SET history_ready = 1, history_cursor = ? WHERE id = ?').run(tail.cursor, sessionId);
    })();
  }

  close() {
    this.db.close();
    this.ownership.close();
  }
}
