import { on } from 'node:events';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { initTRPC, tracked, TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { z } from 'zod';
import { CodexServer } from './codex.js';
import type { HostPassword } from './password.js';
import type { OrbitStore } from './store.js';

interface Options {
  store: OrbitStore;
  password: HostPassword;
  workspaceRoot: string;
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
const agentSettings = z.object({
  name: z.string().trim().min(1).max(80),
  cwd: z.string().trim().max(2048),
  instructions: z.string().trim().max(8000),
  mode: z.enum(['read-only', 'workspace-write']),
  backend: z.literal('codex').default('codex'),
});

export function createOrbitRouter({ store, password, workspaceRoot, command, socket }: Options) {
  const codex = new CodexServer({ cwd: workspaceRoot, command, socket });
  const workers = new Map<string, { worker: ReturnType<CodexServer['turn']>; done: Promise<void> }>();
  const authorized = t.procedure.use(async ({ ctx, next }) => {
    ctx.verification ??= password.verify(ctx.password, ctx.source ?? 'local');
    const access = await ctx.verification;
    if (!access || access.aborted) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: '密码不正确或已修改。' });
    }
    return next({ ctx: { access } });
  });

  function checkedWorkspace(path: string) {
    try {
      const cwd = realpathSync(resolve(workspaceRoot, path || '.'));
      const subpath = relative(workspaceRoot, cwd);
      if (subpath === '..' || subpath.startsWith('..' + sep) || isAbsolute(subpath) || !statSync(cwd).isDirectory()) throw new Error();
      return cwd;
    } catch {
      throw new TRPCError({ code: 'BAD_REQUEST', message: '请选择 Host 工作根目录下已存在的目录。' });
    }
  }

  function agentFor(id: string) {
    const agent = store.agent(id);
    if (!agent) throw new TRPCError({ code: 'NOT_FOUND', message: '找不到此会话。' });
    return agent;
  }

  const router = t.router({
    health: authorized.query(() => ({
      name: 'Orbit Host', version: '0.2.0', workspaceRoot, backend: 'codex' as const,
      agentSettings: true, passwordMinLength: password.minLength,
    })),
    changePassword: authorized.input(z.object({ password: z.string().max(256) })).mutation(async ({ ctx, input }) => {
      await password.change(input.password, ctx.access);
      ctx.revokeOtherClients?.();
    }),
    agents: t.router({
      list: authorized.query(() => store.listAgents()),
      create: authorized.input(agentSettings.extend({ clientAgentId: z.uuid().optional() })).mutation(({ input }) => {
        const { clientAgentId, backend: _backend, ...settings } = input;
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
    }),
    chat: t.router({
      snapshot: authorized.input(conversation).query(({ input }) => {
        agentFor(input.conversationId);
        return store.snapshot(input.conversationId);
      }),
      send: authorized.input(conversation.extend({
        clientMessageId: z.uuid(),
        text: z.string().trim().min(1).max(32_000),
      })).mutation(({ input }) => {
        const agent = agentFor(input.conversationId);
        const cwd = checkedWorkspace(agent.cwd);
        const started = store.begin(agent.conversationId, input.clientMessageId, input.text);
        if (!started) throw new TRPCError({ code: 'CONFLICT', message: '此会话已有一个回合正在运行。' });
        if (started.duplicate) return { runId: started.runId };
        const { runId, assistantId } = started;
        let worker: ReturnType<CodexServer['turn']>;
        try {
          worker = codex.turn({ ...agent, cwd });
        } catch (error) {
          store.finish(agent.conversationId, runId, 'failed', (error as Error).message.slice(0, 600));
          return { runId };
        }
        const done = worker.execute(input.text, {
          thread: (id) => store.saveThread(agent.conversationId, id),
          delta: (text) => store.delta(agent.conversationId, assistantId, text),
          tool: (id, label, state) => store.tool(agent.conversationId, { id: `${runId}:${id}`, runId, label, state }),
        })
          .then(({ state, error }) => store.finish(agent.conversationId, runId, state, error))
          .catch((error: Error) => store.finish(agent.conversationId, runId, 'failed', error.message.slice(0, 600)))
          .finally(() => workers.delete(runId));
        workers.set(runId, { worker, done });
        return { runId };
      }),
      cancel: authorized.input(conversation.extend({ runId: z.uuid() })).mutation(async ({ input }) => {
        const timeline = store.snapshot(input.conversationId);
        if (timeline.runs.some((run) => run.id === input.runId && run.state === 'running')) {
          await workers.get(input.runId)?.worker.cancel();
        }
      }),
      events: authorized.input(conversation.extend({ lastEventId: z.string().regex(/^\d{1,15}$/).optional() }))
        .subscription(async function* ({ input, signal, ctx }) {
          agentFor(input.conversationId);
          let cursor = Number(input.lastEventId ?? 0);
          const active = signal ? AbortSignal.any([signal, ctx.access]) : ctx.access;
          if (active.aborted) return;
          const wake = on(store.changes, input.conversationId, { signal: active });
          try {
            while (!active.aborted) {
              const events = store.after(input.conversationId, cursor);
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
