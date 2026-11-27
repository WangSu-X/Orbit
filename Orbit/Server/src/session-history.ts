import { CodexRpcError, type CodexServer } from './codex.js';
import { sessionPageSize } from './protocol.js';
import type { CodexSession, HistoryCursor, Message, RunState, Session, Tool } from './protocol.js';
import type { OrbitStore } from './store.js';

type Json = Record<string, unknown>;
const nativePageSize = 10;

export interface NativeTurn {
  id: string;
  state: RunState;
  error: string | null;
  messages: Omit<Message, 'runId'>[];
  tools: Omit<Tool, 'runId'>[];
}

export function codexSession(value: unknown): CodexSession | undefined {
  const thread = value as Json | undefined;
  if (typeof thread?.id !== 'string' || typeof thread.cwd !== 'string' || thread.ephemeral === true) return;
  const title = [thread.name, thread.preview]
    .find((part): part is string => typeof part === 'string' && Boolean(part.trim()));
  return {
    threadId: thread.id,
    cwd: thread.cwd,
    title: title?.trim().slice(0, 100) || 'Codex Session',
    updatedAt: typeof thread.updatedAt === 'number' ? thread.updatedAt : 0,
  };
}

function timeFor(id: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/i.test(id)
    ? Number.parseInt(id.slice(0, 13).replace('-', ''), 16) : undefined;
}

function parseTurn(turn: Json, fallback: number): NativeTurn | undefined {
  if (typeof turn.id !== 'string') return;
  const state = turn.status === 'inProgress' ? 'running'
    : turn.status === 'interrupted' || turn.status === 'failed' ? turn.status : 'completed';
  const error = (turn.error as Json | null)?.message;
  const timestamp = timeFor(turn.id) ?? (typeof turn.startedAt === 'number' ? turn.startedAt * 1000 : fallback);
  const messages: NativeTurn['messages'] = [];
  const tools: NativeTurn['tools'] = [];

  for (const [index, item] of (Array.isArray(turn.items) ? turn.items : []).entries() as ArrayIterator<[number, Json]>) {
    if (typeof item.id !== 'string') continue;
    if (item.type === 'userMessage' || item.type === 'agentMessage') {
      const text = item.type === 'agentMessage' ? item.text
        : (Array.isArray(item.content) ? item.content : []).map((part: Json) => {
          if (part.type === 'text') return part.text;
          if (part.type === 'image' || part.type === 'localImage') return '[图片]';
          if (part.type === 'audio' || part.type === 'localAudio') return '[音频]';
          return typeof part.name === 'string' ? part.name : '';
        }).filter(Boolean).join('\n');
      if (typeof text !== 'string' || !text) continue;
      const time = typeof item.startedAtMs === 'number' ? item.startedAtMs : timestamp + index;
      messages.push({ id: item.id, role: item.type === 'userMessage' ? 'user' : 'assistant', text, createdAt: new Date(time).toISOString() });
    } else if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall') {
      const label = item.type === 'commandExecution' ? String(item.command || '运行命令').slice(0, 480)
        : item.type === 'fileChange' ? '更新文件' : String(item.tool || '调用工具').slice(0, 160);
      const state = item.status === 'inProgress' ? 'running'
        : item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0) ? 'failed' : 'completed';
      tools.push({ id: item.id, label, state });
    }
  }
  return { id: turn.id, state, error: typeof error === 'string' ? error.slice(0, 600) : null, messages, tools };
}

export class SessionHistory {
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(private readonly store: OrbitStore, private readonly codex: CodexServer) {}

  async page(conversationId: string, session: Session, before?: HistoryCursor) {
    if (session.source !== 'codex' || !session.threadId) return this.store.snapshot(session.id, before);
    const threadId = session.threadId;
    const previous = this.pending.get(session.id);
    const work = (async () => {
      await previous?.catch(() => {});
      if (!before && !this.store.hasActiveSession(session.id)) await this.refresh(conversationId, session.id, threadId);
      let history = this.store.nativeHistory(session.id);
      let page = this.store.snapshot(session.id, before, Boolean(history.cursor));
      while (history.cursor && page.messages.length < sessionPageSize) {
        const { turns, cursor } = await this.readPage(threadId, history.cursor, this.store.oldestNativeMessage(session.id) - 1000);
        this.store.importTurns(conversationId, session.id, turns, { cursor });
        history = this.store.nativeHistory(session.id);
        page = this.store.snapshot(session.id, before, Boolean(history.cursor));
      }
      return page;
    })();
    this.pending.set(session.id, work);
    try { return await work; }
    finally { if (this.pending.get(session.id) === work) this.pending.delete(session.id); }
  }

  private async refresh(conversationId: string, sessionId: string, threadId: string) {
    const { ready } = this.store.nativeHistory(sessionId);
    let cursor: string | null = null;
    let fallback = Date.now();
    for (;;) {
      const page = await this.readPage(threadId, cursor, fallback);
      // The live turn owns its provider ID and replaces its own streamed data.
      if (this.store.hasActiveSession(sessionId)) return;
      const overlaps = page.turns.some(({ id }) => this.store.hasProviderTurn(sessionId, id));
      this.store.importTurns(conversationId, sessionId, page.turns, ready ? undefined : { cursor: page.cursor });
      if (!ready || overlaps || !page.cursor) return;
      cursor = page.cursor;
      fallback -= nativePageSize * 1000;
    }
  }

  private async readPage(threadId: string, cursor: string | null, fallback: number) {
    const result = await this.providerPage(threadId, cursor);
    const data = Array.isArray(result.data) ? result.data as Json[] : [];
    return {
      turns: data.map((turn, index) => parseTurn(turn, fallback - index * 1000))
        .filter((turn): turn is NativeTurn => Boolean(turn)).reverse(),
      cursor: typeof result.nextCursor === 'string' && result.nextCursor !== cursor ? result.nextCursor : null,
    };
  }

  private async providerPage(threadId: string, cursor: string | null) {
    if (!cursor?.startsWith('legacy:')) {
      try {
        return await this.codex.query('thread/turns/list', {
          threadId, cursor, limit: nativePageSize, sortDirection: 'desc', itemsView: 'full',
        });
      } catch (cause) {
        if (!(cause instanceof CodexRpcError && (cause.code === -32601 || /legacy|unsupported history/i.test(cause.message)))) throw cause;
        if (cursor) throw cause;
      }
    }
    // Older App Servers expose full thread history only.
    const result = await this.codex.query('thread/read', { threadId, includeTurns: true });
    const thread = result.thread as Json | undefined;
    const turns = Array.isArray(thread?.turns) ? [...thread.turns].reverse() : [];
    const offset = cursor ? Number(cursor.slice('legacy:'.length)) : 0;
    const next = offset + nativePageSize;
    return { data: turns.slice(offset, next), nextCursor: next < turns.length ? `legacy:${next}` : null };
  }
}
