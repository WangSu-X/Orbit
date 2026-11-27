import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Agent, EventData, Message, Run, RunState, Timeline, TimelineEvent, Tool } from './protocol.js';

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
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run ON runs(conversation_id) WHERE state = 'running';
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL,
        text TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tools (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), label TEXT NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES agents(conversation_id),
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversation_events ON events(conversation_id, seq);
    `);
    for (const run of this.db.prepare("SELECT id, conversation_id AS conversationId FROM runs WHERE state = 'running'").all() as { id: string; conversationId: string }[]) {
      this.finish(run.conversationId, run.id, 'interrupted', 'Host 重启时此回合仍在执行。');
    }
  }

  password(): PasswordRecord | undefined {
    return this.db.prepare('SELECT salt, digest, length FROM host_password WHERE id = 1').get() as PasswordRecord | undefined;
  }

  savePassword({ salt, digest, length }: PasswordRecord) {
    this.db.prepare('INSERT OR REPLACE INTO host_password VALUES (1, ?, ?, ?)').run(salt, digest, length);
  }

  listAgents(): Agent[] {
    return this.db.prepare('SELECT id, conversation_id AS conversationId, name, cwd, instructions, mode, created_at AS createdAt FROM agents ORDER BY created_at DESC').all() as Agent[];
  }

  agent(conversationId: string) {
    return this.db.prepare('SELECT id, conversation_id AS conversationId, name, cwd, instructions, mode, created_at AS createdAt, thread_id AS threadId FROM agents WHERE conversation_id = ?').get(conversationId) as (Agent & { threadId: string | null }) | undefined;
  }

  agentById(id: string): Agent | undefined {
    return this.db.prepare('SELECT id, conversation_id AS conversationId, name, cwd, instructions, mode, created_at AS createdAt FROM agents WHERE id = ?').get(id) as Agent | undefined;
  }

  createAgent(input: Pick<Agent, 'name' | 'cwd' | 'instructions' | 'mode'>, clientAgentId?: string): Agent {
    const agent = { ...input, id: clientAgentId ?? randomUUID(), conversationId: randomUUID(), createdAt: new Date().toISOString() };
    this.db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, NULL)').run(agent.id, agent.conversationId, agent.name, agent.cwd, agent.instructions, agent.mode, agent.createdAt);
    return agent;
  }

  hasActiveRun(conversationId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE conversation_id = ? AND state = 'running'").get(conversationId));
  }

  updateAgent(conversationId: string, input: Pick<Agent, 'name' | 'cwd' | 'instructions' | 'mode'>) {
    this.db.prepare('UPDATE agents SET name = ?, cwd = ?, instructions = ?, mode = ? WHERE conversation_id = ?')
      .run(input.name, input.cwd, input.instructions, input.mode, conversationId);
  }

  saveThread(conversationId: string, threadId: string) {
    this.db.prepare('UPDATE agents SET thread_id = ? WHERE conversation_id = ?').run(threadId, conversationId);
  }

  private record(conversationId: string, event: EventData) {
    this.db.prepare('INSERT INTO events (conversation_id, payload) VALUES (?, ?)').run(conversationId, JSON.stringify(event));
  }

  begin(conversationId: string, clientMessageId: string, text: string) {
    const existing = this.db.prepare('SELECT id FROM runs WHERE conversation_id = ? AND client_message_id = ?').get(conversationId, clientMessageId) as { id: string } | undefined;
    if (existing) return { runId: existing.id, duplicate: true } as const;
    if (this.hasActiveRun(conversationId)) return null;

    const run: Run = { id: randomUUID(), state: 'running', error: null };
    const createdAt = new Date().toISOString();
    const user: Message = { id: randomUUID(), runId: run.id, role: 'user', text, createdAt };
    const assistant: Message = { id: randomUUID(), runId: run.id, role: 'assistant', text: '', createdAt };
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, NULL)').run(run.id, conversationId, clientMessageId, run.state);
      const insert = this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
      for (const message of [user, assistant]) {
        insert.run(message.id, message.runId, message.role, message.text, message.createdAt);
        this.record(conversationId, { type: 'message', message });
      }
      this.record(conversationId, { type: 'run', run });
    })();
    this.changes.emit(conversationId);
    return { runId: run.id, assistantId: assistant.id, duplicate: false } as const;
  }

  delta(conversationId: string, messageId: string, text: string) {
    if (!text) return;
    this.db.transaction(() => {
      this.db.prepare('UPDATE messages SET text = text || ? WHERE id = ?').run(text, messageId);
      this.record(conversationId, { type: 'delta', messageId, text });
    })();
    this.changes.emit(conversationId);
  }

  tool(conversationId: string, tool: Tool) {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO tools VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, state = excluded.state')
        .run(tool.id, tool.runId, tool.label, tool.state);
      this.record(conversationId, { type: 'tool', tool });
    })();
    this.changes.emit(conversationId);
  }

  finish(conversationId: string, id: string, state: RunState, error: string | null) {
    this.db.transaction(() => {
      this.db.prepare('UPDATE runs SET state = ?, error = ? WHERE id = ?').run(state, error, id);
      const tools = this.db.prepare("SELECT id, label FROM tools WHERE run_id = ? AND state = 'running'").all(id) as Pick<Tool, 'id' | 'label'>[];
      this.db.prepare("UPDATE tools SET state = 'failed' WHERE run_id = ? AND state = 'running'").run(id);
      for (const tool of tools) this.record(conversationId, { type: 'tool', tool: { ...tool, runId: id, state: 'failed' } });
      this.record(conversationId, { type: 'run', run: { id, state, error } });
    })();
    this.changes.emit(conversationId);
  }

  snapshot(conversationId: string): Timeline {
    const messages = this.db.prepare('SELECT m.id, m.run_id AS runId, m.role, m.text, m.created_at AS createdAt FROM messages m JOIN runs r ON r.id = m.run_id WHERE r.conversation_id = ? ORDER BY m.rowid').all(conversationId) as Message[];
    const runs = this.db.prepare('SELECT id, state, error FROM runs WHERE conversation_id = ? ORDER BY rowid').all(conversationId) as Run[];
    const tools = this.db.prepare('SELECT t.id, t.run_id AS runId, t.label, t.state FROM tools t JOIN runs r ON r.id = t.run_id WHERE r.conversation_id = ? ORDER BY t.rowid').all(conversationId) as Tool[];
    const { seq } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE conversation_id = ?').get(conversationId) as { seq: number };
    return { messages, runs, tools, lastSeq: seq };
  }

  after(conversationId: string, cursor: number): TimelineEvent[] {
    const rows = this.db.prepare('SELECT seq, payload FROM events WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT 256').all(conversationId, cursor) as { seq: number; payload: string }[];
    return rows.map(({ seq, payload }) => ({ seq, data: JSON.parse(payload) as EventData }));
  }

  close() {
    this.db.close();
    this.ownership.close();
  }
}
