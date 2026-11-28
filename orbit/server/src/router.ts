import { randomUUID } from 'node:crypto';
import { on } from 'node:events';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { initTRPC, tracked, TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { z } from 'zod';
import { CodexServer } from './codex.js';
import type { HostPassword } from './password.js';
import type { Session } from './protocol.js';
import { codexSession, SessionHistory } from './session-history.js';
import type { OrbitStore } from './store.js';

interface Options {
  store: OrbitStore;
  password: HostPassword;
  workspaceRoot: string;
  sessionRoots?: string[];
  codexSessionScope?: 'workspace' | 'account';
  fullAccessAgentId?: string;
  command: string;
  socket?: string;
}
interface Context {
  password?: string;
  source?: string;
  verification?: Promise<AbortSignal | undefined>;
  revokeOtherClients?: () => void;
}
const t = initTRPC.context<Context>().create({ transformer: superjson });
const conversation = z.object({ conversationId: z.uuid() });
const sessionScope = conversation.extend({ sessionId: z.uuid().optional() });
const historyCursor = z.object({ time: z.iso.datetime(), row: z.number().int().positive() });
const agentSettings = z.object({
  name: z.string().trim().min(1).max(80),
  cwd: z.string().trim().max(2048),
  instructions: z.string().trim().max(8000),
  mode: z.enum(['read-only', 'workspace-write']),
  backend: z.literal('codex').default('codex'),
});

export function createOrbitRouter({ store, password, workspaceRoot, sessionRoots = [], codexSessionScope = 'workspace', fullAccessAgentId, command, socket }: Options) {
  const codex = new CodexServer({ cwd: workspaceRoot, command, socket });
  const allowedSessionRoots = [workspaceRoot, ...sessionRoots];
  const history = new SessionHistory(store, codex);
  const workers = new Map<string, { worker: ReturnType<CodexServer['turn']>; done: Promise<void> }>();
  const authorized = t.procedure.use(async ({ ctx, next }) => {
    ctx.verification ??= password.verify(ctx.password, ctx.source ?? 'local');
    const access = await ctx.verification;
    if (!access || access.aborted) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: '密码不正确或已修改。' });
    }
    return next({ ctx: { access } });
  });

  function resolveWorkspace(path: string, roots = [workspaceRoot]) {
    try {
      const cwd = realpathSync(resolve(workspaceRoot, path || '.'));
      const isAllowed = roots.some((root) => {
        const subpath = relative(root, cwd);
        return subpath !== '..' && !subpath.startsWith('..' + sep) && !isAbsolute(subpath);
      });
      if (isAllowed && statSync(cwd).isDirectory()) return cwd;
    } catch { return undefined; }
  }

  function resolveSessionWorkspace(path: string) {
    return resolveWorkspace(path, allowedSessionRoots);
  }

  function checkedWorkspace(path: string) {
    const cwd = resolveWorkspace(path);
    if (cwd) return cwd;
    throw new TRPCError({ code: 'BAD_REQUEST', message: '请选择 Host 工作根目录下已存在的目录。' });
  }

  function agentFor(id: string) {
    const agent = store.agent(id);
    if (!agent) throw new TRPCError({ code: 'NOT_FOUND', message: '找不到此会话。' });
    return agent;
  }

  function sessionFor({ conversationId, sessionId = conversationId }: z.infer<typeof sessionScope>) {
    agentFor(conversationId);
    const session = store.session(conversationId, sessionId);
    if (!session) throw new TRPCError({ code: 'NOT_FOUND', message: '找不到此 Channel 下的 Session。' });
    return session;
  }

  function discoverable(thread: unknown) {
    const session = codexSession(thread);
    if (!session || !isAbsolute(session.cwd)) return;
    const cwd = resolveSessionWorkspace(session.cwd);
    if (!cwd && codexSessionScope !== 'account') return;
    return { ...session, cwd: cwd ?? session.cwd, canContinue: Boolean(cwd) };
  }

  function sessionCapabilities(session: Session): Session {
    return session.cwd === null ? session : { ...session, canContinue: Boolean(resolveSessionWorkspace(session.cwd)) };
  }

  const router = t.router({
    health: authorized.query(() => ({
      name: 'Orbit Host', version: '0.2.0', workspaceRoot, backend: 'codex' as const,
      agentSettings: true, agentRemoval: true, passwordMinLength: password.minLength,
    })),
    changePassword: authorized.input(z.object({ password: z.string().max(256) })).mutation(async ({ ctx, input }) => {
      await password.change(input.password, ctx.access);
      ctx.revokeOtherClients?.();
    }),
    agents: t.router({
      list: authorized.query(() => store.listAgents()),
      create: authorized.input(agentSettings.extend({ clientAgentId: z.uuid().optional() })).mutation(({ input }) => {
        const { clientAgentId, backend: _backend, ...settings } = input;
        if (clientAgentId && store.isAgentDeleted(clientAgentId)) {
          throw new TRPCError({ code: 'NOT_FOUND', message: '此 Agent 已删除。' });
        }
        const existing = clientAgentId && store.agentById(clientAgentId);
        return existing || store.createAgent({ ...settings, cwd: checkedWorkspace(settings.cwd) }, clientAgentId);
      }),
      update: authorized.input(agentSettings.extend(conversation.shape)).mutation(({ input }) => {
        const { conversationId, backend: _backend, ...settings } = input;
        const original = agentFor(conversationId);
        const cwd = checkedWorkspace(settings.cwd);
        if (store.hasActiveRun(conversationId) && (settings.mode !== original.mode || settings.instructions !== original.instructions || cwd !== original.cwd)) {
          throw new TRPCError({ code: 'CONFLICT', message: '当前回合完成后，可以更新 Agent 的执行配置。' });
        }
        store.updateAgent(conversationId, { ...settings, cwd });
      }),
      remove: authorized.input(conversation).mutation(({ input: { conversationId } }) => {
        if (!store.agent(conversationId)) return;
        if (store.hasActiveRun(conversationId)) {
          throw new TRPCError({ code: 'CONFLICT', message: '请等待当前回合完成后再删除 Agent。' });
        }
        store.deleteAgent(conversationId);
      }),
    }),
    sessions: t.router({
      list: authorized.input(conversation).query(({ input }) => {
        agentFor(input.conversationId);
        return store.sessions(input.conversationId).map(sessionCapabilities);
      }),
      discover: authorized.input(conversation.extend({ cursor: z.string().max(2048).optional() })).query(async ({ input }) => {
        agentFor(input.conversationId);
        const result = await codex.query('thread/list', {
          cursor: input.cursor, limit: 30, sortKey: 'updated_at', sortDirection: 'desc',
          ...(codexSessionScope === 'account' || sessionRoots.length
            ? { modelProviders: [], sourceKinds: ['cli', 'vscode', 'exec', 'appServer'] } : {}),
        });
        return {
          sessions: (Array.isArray(result.data) ? result.data : []).flatMap((thread) => {
            const session = discoverable(thread);
            return session ? [session] : [];
          }),
          cursor: typeof result.nextCursor === 'string' ? result.nextCursor : null,
        };
      }),
      create: authorized.input(conversation.extend({ title: z.string().trim().min(1).max(100) })).mutation(({ input }) => {
        agentFor(input.conversationId);
        return store.createSession(input.conversationId, randomUUID(), input.title);
      }),
      attach: authorized.input(conversation.extend({ threadId: z.string().min(1).max(200) })).mutation(async ({ input }) => {
        agentFor(input.conversationId);
        const result = await codex.query('thread/read', { threadId: input.threadId, includeTurns: false });
        agentFor(input.conversationId);
        const thread = discoverable(result.thread);
        if (!thread || thread.threadId !== input.threadId) {
          throw new TRPCError({ code: 'NOT_FOUND', message: '找不到此 Host 可访问的 Codex Session。' });
        }
        return sessionCapabilities(store.attachSession(input.conversationId, thread));
      }),
    }),
    chat: t.router({
      snapshot: authorized.input(sessionScope.extend({ before: historyCursor.optional() })).query(({ input }) =>
        history.page(input.conversationId, sessionFor(input), input.before)),
      send: authorized.input(sessionScope.extend({
        clientMessageId: z.uuid(),
        text: z.string().trim().min(1).max(32_000),
        continueImported: z.boolean().optional(),
      })).mutation(async ({ input, ctx }) => {
        const agent = agentFor(input.conversationId);
        const session = sessionFor(input);
        const duplicate = store.existingRun(agent.conversationId, session.id, input.clientMessageId);
        if (duplicate) return { runId: duplicate };
        const isImported = session.attached || session.source === 'codex';
        let cwd = isImported && session.cwd !== null
          ? resolveSessionWorkspace(session.cwd) : resolveWorkspace(agent.cwd);
        if (!cwd) {
          if (isImported) {
            throw new TRPCError({ code: 'FORBIDDEN', message: '该 Codex Session 的目录不存在或未获 Host 授权，只能查看历史。' });
          }
          throw new TRPCError({ code: 'BAD_REQUEST', message: '请选择 Host 工作根目录下已存在的目录。' });
        }
        if (isImported && !input.continueImported) {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: '请先选择继续对话。' });
        }
        if (isImported && session.threadId) {
          const [result] = await Promise.all([
            codex.query('thread/read', { threadId: session.threadId, includeTurns: false }),
            history.page(agent.conversationId, session),
          ]);
          const current = codexSession(result.thread);
          cwd = current && isAbsolute(current.cwd) ? resolveSessionWorkspace(current.cwd) : undefined;
          if (!cwd) {
            throw new TRPCError({ code: 'FORBIDDEN', message: '该 Codex Session 的目录不存在或未获 Host 授权，只能查看历史。' });
          }
          const observed = result.thread as { status?: { type?: string } } | undefined;
          if (observed?.status?.type === 'active' || store.hasExternalRun(session.id)) {
            throw new TRPCError({ code: 'CONFLICT', message: 'Codex 正在执行此 Session，请在当前回合结束后继续。' });
          }
        }
        ctx.access.throwIfAborted();
        agentFor(input.conversationId);
        const started = store.begin(agent.conversationId, session.id, input.clientMessageId, input.text);
        if (!started) throw new TRPCError({ code: 'CONFLICT', message: '此会话已有一个回合正在运行。' });
        if (started.duplicate) return { runId: started.runId };
        const { runId, assistantId } = started;
        let worker: ReturnType<CodexServer['turn']>;
        try {
          const mode = agent.id === fullAccessAgentId ? 'danger-full-access' : agent.mode;
          worker = codex.turn({ ...agent, cwd, threadId: session.threadId, mode });
        } catch (error) {
          store.finish(session.id, runId, 'failed', (error as Error).message.slice(0, 600));
          return { runId };
        }
        const done = worker.execute(input.text, {
          thread: (id) => store.saveThread(session.id, id),
          turn: (id) => store.saveProviderTurn(runId, id),
          delta: (text) => store.delta(session.id, runId, assistantId, text),
          tool: (id, label, state) => store.tool(session.id, { id: `${runId}:${id}`, runId, label, state }),
        })
          .then(({ state, error }) => store.finish(session.id, runId, state, error))
          .catch((error: Error) => store.finish(session.id, runId, 'failed', error.message.slice(0, 600)))
          .finally(() => workers.delete(runId));
        workers.set(runId, { worker, done });
        return { runId };
      }),
      cancel: authorized.input(sessionScope.extend({ runId: z.uuid() })).mutation(async ({ input }) => {
        if (store.activeRun(sessionFor(input).id, input.runId)) {
          await workers.get(input.runId)?.worker.cancel();
        }
      }),
      events: authorized.input(sessionScope.extend({ lastEventId: z.string().regex(/^\d{1,15}$/).optional() }))
        .subscription(async function* ({ input, signal, ctx }) {
          const session = sessionFor(input);
          let cursor = Number(input.lastEventId ?? 0);
          const active = signal ? AbortSignal.any([signal, ctx.access]) : ctx.access;
          if (active.aborted) return;
          const wake = on(store.changes, session.id, { signal: active });
          try {
            while (!active.aborted && store.agent(input.conversationId)) {
              const events = store.after(session.id, cursor);
              if (!events.length) {
                if ((await wake.next()).done) return;
                continue;
              }
              for (const event of events) {
                if (active.aborted) return;
                cursor = event.seq;
                yield tracked(String(cursor), event);
              }
            }
          } catch (error) {
            if (!active.aborted) throw error;
          } finally {
            await wake.return?.();
          }
        }),
    }),
  });
  return {
    router,
    async stop() {
      codex.close();
      await Promise.allSettled([...workers.values()].map(({ done }) => done));
    },
  };
}

export type AppRouter = ReturnType<typeof createOrbitRouter>['router'];
