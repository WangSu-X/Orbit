import { passwordChangedCloseCode } from '@orbit/host/protocol';
import type { Agent, Timeline, TimelineEvent } from '@orbit/host/protocol';
import type { AppRouter } from '@orbit/host/router';
import { createTRPCClient, createWSClient, wsLink } from '@trpc/client';
import superjson from 'superjson';
import { computed, onUnmounted, reactive, ref, shallowReactive, watch } from 'vue';
import { agentSettings, loadCatalog, normalizeServerAddress, saveCatalog, signature } from './catalog';
import type { AgentInput, LocalAgent, ServerInput, ServerProfile } from './catalog';

const blankTimeline = (): Timeline => ({ messages: [], runs: [], tools: [], lastSeq: 0 });

function rpcLink(address: string, password: string, callback: { open: () => void; close: (cause?: { code?: number }) => void }) {
  const ws = createWSClient({
    url: address,
    connectionParams: { password },
    onOpen: callback.open,
    onClose: callback.close,
    onError: () => callback.close(),
    retryDelayMs: (count) => Math.min(500 * 2 ** count, 4500),
  });
  const rpc = createTRPCClient<AppRouter>({ links: [wsLink({ client: ws, transformer: superjson })] });
  return { ws, rpc };
}

export function messageFor(error: unknown) {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '操作失败，请重试。';
}

type Link = ReturnType<typeof rpcLink> & {
  password: string;
  supportsSettings: boolean;
  verified: boolean;
  opening?: Promise<Link>;
};
type Status = 'offline' | 'connecting' | 'online' | 'reconnecting';

export function useOrbit() {
  const catalog = reactive(loadCatalog());
  watch(catalog, () => saveCatalog(catalog), { deep: true, flush: 'sync' });
  const servers = computed(() => catalog.servers);
  const agents = computed(() => catalog.agents);
  const activeAgent = computed(() => agents.value.find(({ id }) => id === catalog.selectedId));
  const activeServer = computed(() => servers.value.find(({ id }) => id === activeAgent.value?.serverId));
  const timeline = ref<Timeline>(blankTimeline());
  const statuses = shallowReactive(new Map<string, Status>());
  const passwordMinimums = shallowReactive(new Map<string, number>());
  const computeErrors = shallowReactive(new Map<string, string>());
  const loading = ref(false);
  const error = ref('');
  const conversationId = ref<string>();
  const currentRun = computed(() => timeline.value.runs.find(({ state }) => state === 'running'));
  const activeChatKey = computed(() => activeServer.value && conversationId.value
    ? `${activeServer.value.id}:${conversationId.value}` : '');
  const unacknowledged = shallowReactive(new Map<string, { conversationId: string; clientMessageId: string; text: string }>());
  const requestsInFlight = shallowReactive(new Set<string>());
  const sending = computed(() => requestsInFlight.has(activeChatKey.value));
  const pending = computed(() => unacknowledged.get(activeChatKey.value));
  const agentStatus = computed(() => activeServer.value ? computeStatus(activeServer.value.id) : 'offline');
  const ready = computed(() => Boolean(conversationId.value && agentStatus.value === 'online' && !loading.value));
  const workspaceRoots = shallowReactive(new Map<string, string>());

  const links = new Map<string, Link>();
  let selectionGeneration = 0;
  let subscription: { unsubscribe: () => void } | undefined;

  function computeStatus(id: string): Status {
    return statuses.get(id) ?? 'offline';
  }

  function apply({ seq, data }: TimelineEvent) {
    const list = timeline.value;
    if (seq <= list.lastSeq) return;
    list.lastSeq = seq;
    if (data.type === 'message') list.messages.push(data.message);
    if (data.type === 'delta') {
      const message = list.messages.find(({ id }) => id === data.messageId);
      if (message) message.text += data.text;
    }
    if (data.type === 'run') {
      const index = list.runs.findIndex(({ id }) => id === data.run.id);
      if (index < 0) list.runs.push(data.run);
      else list.runs[index] = data.run;
    }
    if (data.type === 'tool') {
      const index = list.tools.findIndex(({ id }) => id === data.tool.id);
      if (index < 0) list.tools.push(data.tool);
      else list.tools[index] = data.tool;
    }
  }

  function importAgents(serverId: string, remoteAgents: Agent[]) {
    for (const remote of remoteAgents) {
      const existing = agents.value.find((item) => item.chats[serverId]?.conversationId === remote.conversationId || item.id === remote.id);
      const settings = agentSettings({ ...remote, backend: 'codex' });
      const chat = { conversationId: remote.conversationId, applied: signature(settings) };
      if (existing) {
        existing.chats[serverId] ??= chat;
      } else {
        catalog.agents.push({ ...settings, id: remote.id, createdAt: remote.createdAt, serverId, chats: { [serverId]: chat } });
      }
    }
  }

  function unsubscribe() {
    subscription?.unsubscribe();
    subscription = undefined;
  }

  function releaseTransport(id: string, message?: string) {
    const link = links.get(id);
    links.delete(id);
    statuses.delete(id);
    if (message) computeErrors.set(id, message);
    else computeErrors.delete(id);
    if (activeServer.value?.id === id) {
      ++selectionGeneration;
      unsubscribe();
      loading.value = false;
      error.value = message ?? '';
    }
    if (link) void link.ws.close().catch(() => {});
  }

  function verifyServer(server: ServerProfile, link: Link, loadAgents: boolean) {
    const deadline = AbortSignal.timeout(6500);
    const operation = (async () => {
      try {
        const [health, items] = await Promise.all([
          link.rpc.health.query(undefined, { signal: deadline }),
          loadAgents ? link.rpc.agents.list.query(undefined, { signal: deadline }) : undefined,
        ]);
        if (links.get(server.id) !== link) throw new Error('连接已取消。');
        link.verified = true;
        link.supportsSettings = Boolean(health.agentSettings);
        workspaceRoots.set(server.id, health.workspaceRoot);
        passwordMinimums.set(server.id, health.passwordMinLength);
        if (items) importAgents(server.id, items);
        statuses.set(server.id, 'online');
        computeErrors.delete(server.id);
        return link;
      } catch (cause) {
        const message = deadline.aborted ? '连接超时。请确认服务器地址、服务状态和证书。' : messageFor(cause);
        if (links.get(server.id) === link) releaseTransport(server.id, message);
        throw new Error(message);
      } finally {
        link.opening = undefined;
      }
    })();
    link.opening = operation;
    return operation;
  }

  function openServer(server: ServerProfile, password: string) {
    const existing = links.get(server.id);
    if (existing?.password === password) return existing.opening ?? Promise.resolve(existing);
    if (existing) releaseTransport(server.id);
    computeErrors.delete(server.id);
    statuses.set(server.id, 'connecting');
    const link: Link = {
      ...rpcLink(server.address, password, {
        open() {
          if (links.get(server.id) !== link || !link.verified || link.opening) return;
          void verifyServer(server, link, false).then(() => {
            if (!subscription && !loading.value && activeServer.value?.id === server.id) {
              void select(activeAgent.value?.id, true);
            }
          }).catch(() => {});
        },
        close(cause) {
          if (links.get(server.id) !== link) return;
          if (cause?.code === passwordChangedCloseCode) {
            releaseTransport(server.id, '密码已修改，请重新连接。');
          } else if (link.verified) {
            statuses.set(server.id, 'reconnecting');
          }
        },
      }),
      password, verified: false, supportsSettings: false,
    };
    links.set(server.id, link);
    return verifyServer(server, link, true);
  }

  async function select(id = catalog.selectedId ?? undefined, retain = false) {
    const generation = ++selectionGeneration;
    unsubscribe();
    if (!retain || catalog.selectedId !== id) {
      conversationId.value = undefined;
      timeline.value = blankTimeline();
    }
    catalog.selectedId = id ?? null;
    loading.value = false;
    const agent = activeAgent.value;
    const server = activeServer.value;
    if (!agent || !server) return;
    const link = links.get(server.id);
    if (!link) return;
    const requested = agentSettings(agent);
    loading.value = true;
    error.value = '';
    const isCurrent = () => generation === selectionGeneration && activeAgent.value?.id === agent.id && activeServer.value?.id === server.id;

    try {
      await link.opening;
      if (!isCurrent() || links.get(server.id) !== link) return;
      let chat = agent.chats[server.id];
      if (!chat) {
        const remote = await link.rpc.agents.create.mutate({ ...requested, clientAgentId: agent.id }, { signal: AbortSignal.timeout(7000) });
        chat = { conversationId: remote.conversationId, applied: signature(requested) };
        agent.chats[server.id] = chat;
      }
      let deferred = false;
      if (chat.applied !== signature(requested)) {
        if (!link.supportsSettings) throw new Error('此服务器需要升级 Orbit Host 才能同步 Agent 配置。');
        try {
          await link.rpc.agents.update.mutate({ ...requested, conversationId: chat.conversationId }, { signal: AbortSignal.timeout(7000) });
          agent.chats[server.id].applied = signature(requested);
        } catch (cause) {
          if ((cause as { data?: { code?: string } }).data?.code !== 'CONFLICT') throw cause;
          deferred = true;
        }
      }
      if (!isCurrent() || links.get(server.id) !== link) return;
      const id = chat.conversationId;
      const snapshot = await link.rpc.chat.snapshot.query({ conversationId: id }, { signal: AbortSignal.timeout(10_000) });
      if (!isCurrent() || links.get(server.id) !== link) return;
      if (deferred && !snapshot.runs.some(({ state }) => state === 'running')) {
        void select(agent.id, true);
        return;
      }
      if (deferred) error.value = '本次回合完成后会同步 Agent 的新配置。';
      conversationId.value = id;
      timeline.value = snapshot;
      subscription = link.rpc.chat.events.subscribe({ conversationId: id, lastEventId: String(snapshot.lastSeq) }, {
        onData(event) {
          if (!isCurrent() || links.get(server.id) !== link) return;
          apply(event.data);
          if (deferred && !currentRun.value) void select(agent.id, true);
        },
        onError(cause) { if (isCurrent() && links.get(server.id) === link) error.value = messageFor(cause); },
      });
    } catch (cause) {
      if (isCurrent()) {
        conversationId.value = undefined;
        error.value = messageFor(cause);
      }
    } finally {
      if (isCurrent()) loading.value = false;
    }
  }

  function saveAgent(input: AgentInput, id?: string) {
    const name = input.name.trim();
    if (!name) throw new Error('请输入 Agent 名称。');
    const agent = id ? agents.value.find((item) => item.id === id) : undefined;
    const settings = { ...input, name, cwd: input.cwd.trim(), instructions: input.instructions.trim() };
    if (agent) {
      Object.assign(agent, settings);
      void select(agent.id);
    } else {
      const id = crypto.randomUUID();
      catalog.agents.unshift({ ...settings, id, createdAt: new Date().toISOString(), chats: {} });
      void select(id);
    }
  }

  async function saveServer(input: ServerInput, password: string, id?: string) {
    const existing = servers.value.find((item) => item.id === id);
    const address = normalizeServerAddress(input.address);
    const profile = { name: input.name.trim() || new URL(address).host, address };
    if (servers.value.some((other) => other.id !== id && other.address === address)) throw new Error('该服务器已添加。');
    if (existing) {
      if (existing.address !== address) {
        if (agents.value.some((agent) => agent.chats[existing.id])) {
          throw new Error('这个地址已有私聊记录。请新增 Compute，再在 Agent 设置里切换。');
        }
        releaseTransport(existing.id);
        workspaceRoots.delete(existing.id);
        passwordMinimums.delete(existing.id);
      }
      Object.assign(existing, profile);
      return existing.id;
    }

    const server = { ...profile, id: crypto.randomUUID() };
    try {
      await authorize(server, password);
    } catch (cause) {
      computeErrors.delete(server.id);
      throw cause;
    }
    catalog.servers.push(server);
    return server.id;
  }

  async function authorize(server: ServerProfile, password: string) {
    if (password.length < 4 || password.length > 256) throw new Error('请输入服务器密码。');
    await openServer(server, password);
    if (activeServer.value?.id === server.id) await select(activeAgent.value?.id, true);
  }

  async function importFrom(server: ServerProfile) {
    const link = links.get(server.id);
    if (!link) throw new Error('请先连接 Compute。');
    const items = await link.rpc.agents.list.query(undefined, { signal: AbortSignal.timeout(6500) });
    if (links.get(server.id) !== link) return;
    importAgents(server.id, items);
    let previous: string | null = null;
    try { previous = localStorage.getItem('orbit.active-conversation'); }
    catch { /* A previous selection is optional. */ }
    const available = agents.value.filter((item) => item.serverId === server.id && item.chats[server.id]);
    const first = available.find((item) => item.id === activeAgent.value?.id)
      ?? available.find((item) => item.chats[server.id].conversationId === previous) ?? available[0];
    if (!first) throw new Error('这台服务器没有可以导入的 Agent。');
    await select(first.id, first.id === activeAgent.value?.id);
  }

  async function changePassword(server: ServerProfile, password: string) {
    const link = links.get(server.id);
    if (!link || computeStatus(server.id) !== 'online') throw new Error('请先连接 Compute。');
    await link.rpc.changePassword.mutate({ password }, { signal: AbortSignal.timeout(6500) });
    if (links.get(server.id) !== link) return;
    releaseTransport(server.id);
    try { await authorize(server, password); }
    catch (cause) { throw new Error(`密码已修改，重新连接失败。${messageFor(cause)}`); }
  }

  onUnmounted(() => {
    for (const id of links.keys()) releaseTransport(id);
  });

  async function send(text: string) {
    const id = conversationId.value;
    const server = activeServer.value;
    const link = server && links.get(server.id);
    const key = activeChatKey.value;
    if (!id || !ready.value || !link || sending.value) return false;
    const request = pending.value ?? { conversationId: id, clientMessageId: crypto.randomUUID(), text };
    if (!request.text.trim()) return false;
    unacknowledged.set(key, request);
    requestsInFlight.add(key);
    error.value = '';
    try {
      await link.rpc.chat.send.mutate(request, { signal: AbortSignal.timeout(10_000) });
      unacknowledged.delete(key);
      return true;
    } catch (cause) {
      if ((cause as { data?: { code?: string } })?.data?.code) unacknowledged.delete(key);
      throw cause;
    } finally {
      requestsInFlight.delete(key);
    }
  }

  async function cancel() {
    const server = activeServer.value;
    const link = server && links.get(server.id);
    if (ready.value && link && conversationId.value && currentRun.value) {
      await link.rpc.chat.cancel.mutate({ conversationId: conversationId.value, runId: currentRun.value.id }, { signal: AbortSignal.timeout(10_000) });
    }
  }

  return {
    servers, agents, activeAgent, activeServer, agentStatus, ready, error, timeline, currentRun, loading, sending,
    pending, workspaceRoots, passwordMinimums, computeErrors, computeStatus, saveAgent, saveServer,
    authorize, importFrom, changePassword, disconnect: releaseTransport, select, send, cancel,
  };
}
