import { spawn } from 'node:child_process';
import { setMaxListeners } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import type { Agent, RunState, Tool } from './protocol.js';

type Json = Record<string, unknown>;
type Notification = { method: string; params?: Json; id?: number | string };
type Reply = { id: number | string; result?: Json; error?: { code?: number; message?: string } };
type ExecutionSettings = Pick<Agent, 'cwd' | 'instructions'> & { mode: Agent['mode'] | 'danger-full-access' };
type ThreadOwner = ExecutionSettings & { threadId: string | null };
type ServerOptions = { cwd: string; command: string; socket?: string };
type TurnResult = { state: RunState; error: string | null };

export class CodexRpcError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

export interface CodexEvents {
  thread: (id: string) => void;
  turn: (id: string) => void;
  delta: (text: string) => void;
  tool: (id: string, label: string, state: Tool['state']) => void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

class CodexConnection {
  private readonly input: Writable;
  private readonly stop: () => void;
  private readonly disconnected = new AbortController();
  readonly signal = this.disconnected.signal;
  private readonly pending = new Map<number, { resolve: (value: Json) => void; reject: (reason: Error) => void }>();
  private readonly threads = new Map<string, ExecutionSettings>();
  private readonly listeners = new Map<string, (message: Notification) => void>();
  private initialized?: Promise<void>;
  private sequence = 0;
  private users = 0;
  private retired = false;

  constructor(options: ServerOptions, private readonly onClose: () => void) {
    setMaxListeners(0, this.signal);
    const transport = options.socket
      ? createConnection(options.socket)
      : spawn(options.command, ['app-server', '--listen', 'stdio://'], { cwd: options.cwd, windowsHide: true });
    const output = 'stdout' in transport ? transport.stdout : transport;
    this.input = 'stdin' in transport ? transport.stdin : transport;
    if ('stderr' in transport) {
      transport.stderr.resume();
      this.stop = () => { transport.stdin.end(); transport.kill(); };
      transport.on('close', (code) => this.close(new Error(`Codex App Server 已退出（${code ?? '信号'}）。`)));
    } else {
      this.stop = () => transport.destroy();
      transport.on('close', () => this.close(new Error('Codex App Server 连接已关闭。')));
    }
    this.input.on('error', (error) => this.close(error));
    output.on('error', (error) => this.close(error));
    transport.on('error', (error) => this.close(error));
    const lines = createInterface({ input: output });
    output.on('close', () => lines.close());
    lines.on('line', (line) => {
      if (this.signal.aborted) return;
      try { this.receive(JSON.parse(line) as Notification | Reply); }
      catch (error) {
        this.close(error instanceof Error ? error : new Error('无法读取 Codex 事件。'));
      }
    });
  }

  private receive(message: Notification | Reply) {
    if ('method' in message) {
      if (message.id !== undefined) {
        this.send({ id: message.id, error: { code: -32601, message: 'Orbit MVP does not grant interactive approvals or additional permissions.' } });
        return;
      }
      const threadId = message.params?.threadId;
      if (typeof threadId !== 'string') return;
      if (message.method === 'thread/closed') this.threads.delete(threadId);
      this.listeners.get(threadId)?.(message);
    } else if (typeof message.id === 'number') {
      const request = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) request?.reject(new CodexRpcError(message.error.message || 'Codex 请求失败。', message.error.code));
      else request?.resolve(message.result ?? {});
    }
  }

  private send(message: Json) {
    this.signal.throwIfAborted();
    this.input.write(JSON.stringify(message) + '\n');
  }

  async request(method: string, params: Json) {
    this.signal.throwIfAborted();
    const id = ++this.sequence;
    const request = deferred<Json>();
    this.pending.set(id, request);
    const timeout = setTimeout(() => this.close(new Error(`Codex 请求超时（${method}）。`)), 60_000);
    try {
      this.send({ id, method, params });
      return await request.promise;
    } finally {
      this.pending.delete(id);
      clearTimeout(timeout);
    }
  }

  ready() {
    this.initialized ??= this.request('initialize', { clientInfo: { name: 'orbit', title: 'Orbit', version: '0.1.0' } })
      .then(() => this.send({ method: 'initialized' }))
      .catch((error: Error) => {
        this.close(error);
        throw error;
      });
    return this.initialized;
  }

  settingsChanged(agent: ThreadOwner) {
    const loaded = agent.threadId && this.threads.get(agent.threadId);
    return loaded && (loaded.cwd !== agent.cwd || loaded.mode !== agent.mode || loaded.instructions !== agent.instructions);
  }

  async loadThread(agent: ThreadOwner) {
    this.signal.throwIfAborted();
    if (agent.threadId && this.threads.has(agent.threadId)) return agent.threadId;
    const config = {
      cwd: agent.cwd,
      approvalPolicy: 'never',
      sandbox: agent.mode,
      developerInstructions: agent.instructions,
      config: {
        'sandbox_workspace_write.network_access': false,
        'sandbox_workspace_write.exclude_tmpdir_env_var': true,
        'sandbox_workspace_write.exclude_slash_tmp': true,
      },
    };
    const result = agent.threadId
      ? await this.request('thread/resume', { ...config, threadId: agent.threadId, excludeTurns: true })
      : await this.request('thread/start', config);
    const thread = result.thread as Json | undefined;
    if (typeof thread?.id !== 'string') throw new Error('Codex 未返回会话 ID。');
    this.threads.set(thread.id, { cwd: agent.cwd, mode: agent.mode, instructions: agent.instructions });
    return thread.id;
  }

  watch(threadId: string, listener: (message: Notification) => void) {
    if (this.listeners.has(threadId)) throw new Error('此 Codex 会话已有一个回合正在运行。');
    this.listeners.set(threadId, listener);
    return () => this.listeners.delete(threadId);
  }

  retain() {
    this.users++;
    return () => {
      if (--this.users === 0 && this.retired) this.close();
    };
  }

  retire() {
    this.retired = true;
    if (this.users === 0) this.close();
  }

  close(error = new Error('Codex App Server 已停止。')) {
    if (this.signal.aborted) return;
    this.disconnected.abort(error);
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.threads.clear();
    this.listeners.clear();
    this.stop();
    this.onClose();
  }
}

class CodexTurn {
  private threadId?: string;
  private turnId?: string;
  private interrupt?: Promise<void>;
  private cancelling = false;

  constructor(private readonly connection: CodexConnection, private readonly agent: ThreadOwner) {}

  private sendInterrupt() {
    if (!this.threadId || !this.turnId) return Promise.resolve();
    this.interrupt ??= this.connection.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).then(() => {});
    return this.interrupt;
  }

  async cancel() {
    this.cancelling = true;
    await this.sendInterrupt();
  }

  async execute(text: string, events: CodexEvents): Promise<TurnResult> {
    const release = this.connection.retain();
    let unwatch: (() => void) | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let interruptDeadline: ReturnType<typeof setTimeout> | undefined;
    let timeoutError: Error | undefined;
    const finished = deferred<Json>();
    const disconnect = () => finished.reject(this.connection.signal.reason);
    void finished.promise.catch(() => {});

    try {
      await this.connection.ready();
      if (this.cancelling) return { state: 'interrupted', error: null };
      const agent = this.agent;
      const threadId = await this.connection.loadThread(agent);
      this.threadId = threadId;
      if (threadId !== agent.threadId) events.thread(threadId);
      if (this.cancelling) return { state: 'interrupted', error: null };
      this.connection.signal.throwIfAborted();
      this.connection.signal.addEventListener('abort', disconnect);

      const handle = turnEvents(events, (turn) => {
        clearTimeout(interruptDeadline);
        interruptDeadline = undefined;
        finished.resolve(turn);
      });
      // Notifications may arrive while the turn/start request is still outstanding.
      const early: Notification[] = [];
      unwatch = this.connection.watch(threadId, (message) => {
        if (message.method === 'thread/closed') {
          finished.reject(new Error('Codex 会话在回合执行时关闭。'));
        } else if (this.turnId) {
          handle(this.turnId, message);
        } else {
          early.push(message);
        }
      });

      const response = await this.connection.request('turn/start', {
        threadId,
        cwd: agent.cwd,
        approvalPolicy: 'never',
        sandboxPolicy: {
          'danger-full-access': { type: 'dangerFullAccess' },
          'workspace-write': { type: 'workspaceWrite', writableRoots: [agent.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
          'read-only': { type: 'readOnly', networkAccess: false },
        }[agent.mode],
        input: [{ type: 'text', text, text_elements: [] }],
      });
      const turn = response.turn as Json | undefined;
      if (typeof turn?.id !== 'string') {
        const error = new Error('Codex 未返回回合 ID。');
        this.connection.close(error);
        throw error;
      }
      this.turnId = turn.id;
      events.turn(turn.id);
      for (const message of early) handle(turn.id, message);
      early.length = 0;
      if (this.cancelling) void this.sendInterrupt().catch(() => {});

      deadline = setTimeout(() => {
        const error = new Error('Codex 回合超过 30 分钟，已停止。');
        timeoutError = error;
        interruptDeadline = setTimeout(() => this.connection.close(error), 5000);
        void this.sendInterrupt().catch(() => {
          if (interruptDeadline) this.connection.close(error);
        });
      }, 30 * 60 * 1000);

      const outcome = await finished.promise;
      if (timeoutError) return { state: 'failed', error: timeoutError.message };
      if (outcome.status === 'completed') return { state: 'completed', error: null };
      if (outcome.status === 'interrupted') return { state: 'interrupted', error: null };
      const error = outcome.error as Json | undefined;
      return { state: 'failed', error: String(error?.message ?? 'Codex 未完成此回合。').slice(0, 600) };
    } finally {
      clearTimeout(deadline);
      clearTimeout(interruptDeadline);
      interruptDeadline = undefined;
      unwatch?.();
      this.connection.signal.removeEventListener('abort', disconnect);
      release();
    }
  }
}

function turnEvents(events: CodexEvents, complete: (turn: Json) => void) {
  const byItem = new Map<string, string>();
  const tools = new Map<string, string>();
  function append(itemId: string, delta: string) {
    if (!delta) return;
    const previous = byItem.get(itemId);
    const separator = previous === undefined && byItem.size ? '\n\n' : '';
    byItem.set(itemId, (previous ?? '') + delta);
    events.delta(separator + delta);
  }

  return (turnId: string, { method, params }: Notification) => {
    if (!params) return;
    if (method === 'turn/completed') {
      const turn = params.turn as Json | undefined;
      if (turn?.id === turnId) complete(turn);
      return;
    }
    if (params.turnId !== turnId) return;
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string' && typeof params.itemId === 'string') {
      append(params.itemId, params.delta);
    }
    if (method !== 'item/started' && method !== 'item/completed') return;
    const item = params.item as Json | undefined;
    if (typeof item?.id !== 'string') return;
    if (item.type === 'agentMessage' && method === 'item/completed' && typeof item.text === 'string') {
      const streamed = byItem.get(item.id) ?? '';
      if (item.text.startsWith(streamed)) append(item.id, item.text.slice(streamed.length));
    }
    if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall') {
      const label = tools.get(item.id) ?? (
        item.type === 'commandExecution' ? String(item.command || '运行命令').slice(0, 480)
          : item.type === 'fileChange' ? '更新文件' : String(item.tool || '调用工具').slice(0, 160)
      );
      tools.set(item.id, label);
      const state = method === 'item/started' ? 'running'
        : item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0) ? 'failed'
        : 'completed';
      events.tool(item.id, label, state);
    }
  };
}

export class CodexServer {
  private current?: CodexConnection;
  private readonly connections = new Set<CodexConnection>();
  private stopped = false;

  constructor(private readonly options: ServerOptions) {}

  turn(agent: ThreadOwner) {
    // A loaded thread keeps its original instructions. Let other active turns finish
    // on the old connection while a fresh server loads the updated settings from Host.
    if (this.current?.settingsChanged(agent)) {
      const previous = this.current;
      this.current = undefined;
      previous.retire();
    }
    return new CodexTurn(this.connection(), agent);
  }

  async query(method: 'thread/list' | 'thread/read' | 'thread/turns/list', params: Json) {
    const connection = this.connection();
    const release = connection.retain();
    try {
      await connection.ready();
      return await connection.request(method, params);
    } finally {
      release();
    }
  }

  private connection() {
    if (this.stopped) throw new Error('Codex App Server 已停止。');
    if (!this.current) {
      const connection = new CodexConnection(this.options, () => {
        this.connections.delete(connection);
        if (this.current === connection) this.current = undefined;
      });
      this.current = connection;
      this.connections.add(connection);
    }
    return this.current;
  }

  close() {
    this.stopped = true;
    for (const connection of this.connections) connection.close();
  }
}
