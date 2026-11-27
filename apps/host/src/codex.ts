import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Agent, RunState, Tool } from './protocol.js';

type Json = Record<string, unknown>;
type Notification = { method: string; params?: Json; id?: JsonId };
type JsonId = number | string;
interface Reply { id: JsonId; result?: Json; error?: { message?: string } }

export interface CodexEvents {
  thread: (id: string) => void;
  delta: (text: string) => void;
  tool: (id: string, label: string, state: Tool['state']) => void;
}

export class CodexTurn {
  private readonly input: Writable;
  private readonly output: Readable;
  private readonly stop: () => void;
  private readonly pending = new Map<number, { resolve: (value: Json) => void; reject: (reason: Error) => void }>();
  private notify?: (msg: Notification) => void;
  private disconnected: Error | undefined;
  private failTurn?: (error: Error) => void;
  private sequence = 0;
  private threadId: string | undefined;
  private turnId: string | undefined;
  private interrupt: Promise<void> | undefined;
  private cancelling = false;

  constructor(options: { cwd: string; command: string; socket?: string }) {
    if (options.socket) {
      const socket = createConnection(options.socket);
      this.input = this.output = socket;
      this.stop = () => socket.destroy();
      socket.on('error', (error) => this.disconnect(error));
      socket.on('close', () => this.disconnect(new Error('Codex App Server 连接已关闭。')));
    } else {
      const child = spawn(options.command, ['app-server', '--listen', 'stdio://'], { cwd: options.cwd, windowsHide: true });
      this.input = child.stdin;
      this.output = child.stdout;
      this.stop = () => { child.stdin.end(); child.kill(); };
      child.stderr.resume();
      child.on('error', (error) => this.disconnect(error));
      child.on('close', (code) => this.disconnect(new Error(`Codex App Server 已退出（${code ?? '信号'}）。`)));
      this.input.on('error', (error) => this.disconnect(error));
    }
    const lines = createInterface({ input: this.output });
    this.output.on('close', () => lines.close());
    lines.on('line', (line) => {
      try {
        const message = JSON.parse(line) as Notification | Reply;
        if ('method' in message) {
          if (message.id !== undefined) {
            this.send({ id: message.id, error: { code: -32601, message: 'Orbit MVP does not grant interactive approvals or additional permissions.' } });
          } else {
            this.notify?.(message);
          }
        } else if (typeof message.id === 'number') {
          const request = this.pending.get(message.id);
          this.pending.delete(message.id);
          if (message.error) request?.reject(new Error(message.error.message || 'Codex 请求失败。'));
          else request?.resolve(message.result ?? {});
        }
      } catch (error) {
        this.disconnect(error instanceof Error ? error : new Error('无法读取 Codex 事件。'));
        this.stop();
      }
    });
  }

  private disconnect(error: Error) {
    this.disconnected ??= error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.failTurn?.(error);
  }

  private send(msg: Json) {
    if (this.disconnected) throw this.disconnected;
    this.input.write(JSON.stringify(msg) + '\n');
  }

  private request(method: string, params: Json) {
    return new Promise<Json>((resolve, reject) => {
      if (this.disconnected) { reject(this.disconnected); return; }
      const id = ++this.sequence;
      this.pending.set(id, { resolve, reject });
      try { this.send({ id, method, params }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  private sendInterrupt() {
    if (!this.threadId || !this.turnId) return Promise.resolve();
    this.interrupt ??= this.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).then(() => {});
    return this.interrupt;
  }

  async cancel() {
    this.cancelling = true;
    await this.sendInterrupt();
  }

  async execute(agent: Agent & { threadId: string | null }, text: string, events: CodexEvents): Promise<{ state: RunState; error: string | null }> {
    const byItem = new Map<string, string>();
    const tools = new Map<string, string>();
    function append(itemId: string, delta: string) {
      if (!delta) return;
      const previous = byItem.get(itemId);
      const separator = previous === undefined && byItem.size ? '\n\n' : '';
      byItem.set(itemId, (previous ?? '') + delta);
      events.delta(separator + delta);
    }
    const finished = new Promise<Json>((resolve, reject) => {
      this.failTurn = reject;
      this.notify = ({ method, params }) => {
        if (!params || (params.threadId && params.threadId !== this.threadId)) return;
        if (method === 'item/agentMessage/delta' && typeof params.delta === 'string' && typeof params.itemId === 'string') {
          append(params.itemId, params.delta);
        }
        if ((method === 'item/started' || method === 'item/completed') && params.item && typeof params.item === 'object') {
          const item = params.item as Json;
          if (typeof item.id !== 'string') return;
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
        }
        if (method === 'turn/completed' && params.turn && typeof params.turn === 'object') resolve(params.turn as Json);
      };
    });
    void finished.catch(() => {});
    const timeout = setTimeout(() => {
      this.disconnect(new Error('Codex 回合超过 30 分钟，已停止。'));
      this.stop();
    }, 30 * 60 * 1000);
    const startupTimeout = setTimeout(() => {
      this.disconnect(new Error('Codex App Server 启动或恢复会话超时。'));
      this.stop();
    }, 60_000);
    try {
      await this.request('initialize', { clientInfo: { name: 'orbit', title: 'Orbit', version: '0.1.0' } });
      this.send({ method: 'initialized' });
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
      if (this.cancelling) return { state: 'interrupted', error: null };
      const result = agent.threadId
        ? await this.request('thread/resume', { ...config, threadId: agent.threadId, excludeTurns: true })
        : await this.request('thread/start', config);
      const thread = result.thread as Json | undefined;
      if (!thread || typeof thread.id !== 'string') throw new Error('Codex 未返回会话 ID。');
      this.threadId = thread.id;
      events.thread(thread.id);
      if (this.cancelling) return { state: 'interrupted', error: null };
      const response = await this.request('turn/start', {
        threadId: thread.id,
        cwd: agent.cwd,
        approvalPolicy: 'never',
        sandboxPolicy: agent.mode === 'workspace-write'
          ? { type: 'workspaceWrite', writableRoots: [agent.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
          : { type: 'readOnly', networkAccess: false },
        input: [{ type: 'text', text, text_elements: [] }],
      });
      clearTimeout(startupTimeout);
      const turn = response.turn as Json | undefined;
      if (!turn || typeof turn.id !== 'string') throw new Error('Codex 未返回回合 ID。');
      this.turnId = turn.id;
      if (this.cancelling) void this.sendInterrupt().catch(() => {});
      const outcome = await finished;
      if (outcome.status === 'completed') return { state: 'completed', error: null };
      if (outcome.status === 'interrupted') return { state: 'interrupted', error: null };
      const error = outcome.error as Json | undefined;
      return { state: 'failed', error: String(error?.message ?? 'Codex 未完成此回合。').slice(0, 600) };
    } finally {
      clearTimeout(startupTimeout);
      clearTimeout(timeout);
      this.close();
    }
  }

  close() {
    this.disconnect(new Error('Codex App Server 已停止。'));
    this.stop();
  }
}
