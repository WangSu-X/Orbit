import { invoke, isTauri } from '@tauri-apps/api/core';
import type { Agent, Timeline, TimelineEvent } from '@orbit/host/protocol';
import type { AppRouter } from '@orbit/host/router';
import { createTRPCClient, createWSClient, wsLink } from '@trpc/client';
import superjson from 'superjson';
import { computed, onUnmounted, reactive, ref, shallowReactive, watch } from 'vue';
import { agentSettings, loadCatalog, sameEndpoint, saveCatalog, signature } from './catalog';
import type { AgentInput, LocalAgent, ServerInput, ServerProfile } from './catalog';

export const native = isTauri();
const blankTimeline = (): Timeline => ({ messages: [], runs: [], tools: [], lastSeq: 0 });

function rpcLink(port: number, token: string, callback: { open: () => void; close: () => void }) {
  const ws = createWSClient({
    url: `ws://127.0.0.1:${port}/orbit`,
    connectionParams: { token },
    onOpen: callback.open,
    onClose: callback.close,
    onError: callback.close,
    retryDelayMs: (count) => Math.min(500 * 2 ** count, 4500),
  });
  const rpc = createTRPCClient<AppRouter>({ links: [wsLink({ client: ws, transformer: superjson })] });
  return { ws, rpc };
}

export function messageFor(error: unknown) {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '操作失败，请重试。';
}

type Link = ReturnType<typeof rpcLink> & {
  serverId: string;
  workspaceRoot: string;
  supportsSettings: boolean;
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
  const status = ref<Status>('offline');
  const attemptingServer = ref<string | null>(null);
  const loading = ref(false);
  const sending = ref(false);
  const error = ref('');
  const conversationId = ref<string>();
  const currentRun = computed(() => timeline.value.runs.find(({ state }) => state === 'running'));
  const tokens = shallowReactive(new Map<string, string>());
  const unacknowledged = shallowReactive(new Map<string, { conversationId: string; clientMessageId: string; text: string }>());
  const pending = computed(() => unacknowledged.get(conversationId.value ?? ''));
  const ready = computed(() => Boolean(conversationId.value && activeServer.value?.id === attemptingServer.value && status.value === 'online' && !loading.value));
  const agentStatus = computed(() => activeServer.value?.id === attemptingServer.value ? status.value : 'offline');
  const workspaceRoots = shallowReactive(new Map<string, string>());

  let transport: Link | undefined;
  let target: string | undefined;
  let connectionGeneration = 0;
  let selectionGeneration = 0;
  let subscription: { unsubscribe: () => void } | undefined;
  let opening: { serverId: string; promise: Promise<Link | undefined> } | undefined;
  let nativePort: number | undefined;
  let tunnelQueue = Promise.resolve();

  function queueTunnel<T>(action: () => Promise<T>) {
    const result = tunnelQueue.then(action);
    tunnelQueue = result.then(() => {}, () => {});
    return result;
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

  function releaseTransport() {
    const last = transport;
    transport = undefined;
    unsubscribe();
    if (last) void last.ws.close().catch(() => {});
  }

  function openServer(server: ServerProfile, reconnect = false): Promise<Link | undefined> {
    if (opening?.serverId === server.id) return opening.promise;
    if (transport?.serverId === server.id && status.value === 'online') return Promise.resolve(transport);
    const token = tokens.get(server.id);
    if (!token) return Promise.resolve(undefined);
    const generation = ++connectionGeneration;
    target = server.id;
    attemptingServer.value = server.id;
    status.value = reconnect ? 'reconnecting' : 'connecting';
    releaseTransport();

    const promise = (async () => {
      let verified = false;
      let deadline: AbortSignal | undefined;
      try {
        const port = await queueTunnel(async () => {
          if (generation !== connectionGeneration) return;
          if (native) {
            const localPort = await invoke<number>('connect_ssh', { options: {
              host: server.host, username: server.username, sshPort: server.sshPort,
              hostPort: server.hostPort, identityFile: server.identityFile || null,
            } });
            if (generation === connectionGeneration) nativePort = localPort;
            return localPort;
          }
          return server.forwardedPort;
        });
        if (generation !== connectionGeneration || !port) return;
        const client = rpcLink(port, token, {
          open() {
            if (!verified || generation !== connectionGeneration) return;
            status.value = 'online';
            error.value = '';
            if (!subscription && activeServer.value?.id === server.id) void select(activeAgent.value?.id, true);
          },
          close() {
            if (verified && generation === connectionGeneration) status.value = 'reconnecting';
          },
        });
        const link: Link = { ...client, serverId: server.id, workspaceRoot: '', supportsSettings: false };
        transport = link;
        deadline = AbortSignal.timeout(6500);
        const [health, items] = await Promise.all([
          link.rpc.health.query(undefined, { signal: deadline }),
          link.rpc.agents.list.query(undefined, { signal: deadline }),
        ]);
        if (generation !== connectionGeneration) return;
        link.workspaceRoot = health.workspaceRoot;
        link.supportsSettings = Boolean(health.agentSettings);
        workspaceRoots.set(server.id, health.workspaceRoot);
        importAgents(server.id, items);
        verified = true;
        status.value = 'online';
        error.value = '';
        return link;
      } catch (cause) {
        if (generation !== connectionGeneration) return;
        releaseTransport();
        nativePort = undefined;
        status.value = reconnect ? 'reconnecting' : 'offline';
        if (!reconnect) target = undefined;
        error.value = deadline?.aborted
          ? '等待 Orbit Host 响应超时。请确认远端服务已启动且 Host 端口正确。'
          : messageFor(cause);
        if ((cause as { data?: { code?: string } })?.data?.code === 'UNAUTHORIZED') {
          tokens.delete(server.id);
          target = undefined;
          status.value = 'offline';
        }
        if (native) void queueTunnel(async () => {
          if (generation === connectionGeneration) await invoke('disconnect_ssh').catch(() => {});
        });
      } finally {
        if (generation === connectionGeneration) opening = undefined;
      }
    })();
    opening = { serverId: server.id, promise };
    return promise;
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
    if (!agent || !server || !tokens.has(server.id)) return;
    const requested = agentSettings(agent);
    loading.value = true;
    error.value = '';
    const isCurrent = () => generation === selectionGeneration && activeAgent.value?.id === agent.id && activeServer.value?.id === server.id;

    try {
      const link = await openServer(server);
      if (!link || !isCurrent() || link !== transport) return;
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
      if (!isCurrent() || link !== transport) return;
      const id = chat.conversationId;
      const snapshot = await link.rpc.chat.snapshot.query({ conversationId: id }, { signal: AbortSignal.timeout(10_000) });
      if (!isCurrent() || link !== transport) return;
      if (deferred && !snapshot.runs.some(({ state }) => state === 'running')) {
        void select(agent.id, true);
        return;
      }
      if (deferred) error.value = '本次回合完成后会同步 Agent 的新配置。';
      conversationId.value = id;
      timeline.value = snapshot;
      subscription = link.rpc.chat.events.subscribe({ conversationId: id, lastEventId: String(snapshot.lastSeq) }, {
        onData(event) {
          if (!isCurrent() || transport !== link) return;
          apply(event.data);
          if (deferred && !currentRun.value) void select(agent.id, true);
        },
        onError(cause) { if (isCurrent() && transport === link) error.value = messageFor(cause); },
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

  function saveServer(input: ServerInput, id?: string) {
    const existing = servers.value.find((item) => item.id === id);
    const profile = { ...input, name: input.name.trim(), host: input.host.trim(), username: input.username.trim(), identityFile: input.identityFile.trim() };
    profile.name ||= profile.host || 'SSH 转发';
    if (native && (!profile.host || !profile.username)) throw new Error('请输入 SSH 主机和用户名。');
    if ([profile.sshPort, profile.hostPort, profile.forwardedPort].some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error('端口必须介于 1 和 65535。');
    }
    if (servers.value.some((other) => other.id !== id && sameEndpoint(other, profile, native))) throw new Error('该服务器已添加。');
    if (existing) {
      if (!sameEndpoint(existing, profile, native) && agents.value.some((agent) => agent.chats[existing.id])) {
        throw new Error('这个地址已有私聊记录。请新增服务器，再在 Agent 设置里切换。');
      }
      if (!sameEndpoint(existing, profile, native)) {
        tokens.delete(existing.id);
        workspaceRoots.delete(existing.id);
        if (attemptingServer.value === existing.id) void disconnect();
      }
      Object.assign(existing, profile);
      return existing.id;
    }
    const server = { ...profile, id: crypto.randomUUID() };
    catalog.servers.push(server);
    return server.id;
  }

  async function authorize(server: ServerProfile, value: string, importing = false) {
    const token = value.trim();
    if (token.length < 32) throw new Error('请输入远端 Orbit Host 的访问令牌。');
    if (!native && !import.meta.env.DEV) throw new Error('请在 Orbit 桌面应用中连接 SSH。');
    const reuse = transport?.serverId === server.id && status.value === 'online' && token === tokens.get(server.id);
    tokens.set(server.id, token);
    error.value = '';
    if (transport?.serverId === server.id && !reuse) {
      releaseTransport();
      status.value = 'offline';
    }
    const link = await openServer(server);
    if (!link) throw new Error(error.value || '未能连接服务器。');
    if (importing) {
      if (reuse) importAgents(server.id, await link.rpc.agents.list.query(undefined, { signal: AbortSignal.timeout(6500) }));
      let previous: string | null = null;
      try { previous = localStorage.getItem('orbit.active-conversation'); }
      catch { /* A previous selection is optional. */ }
      const available = agents.value.filter((item) => item.serverId === server.id && item.chats[server.id]);
      const first = available.find((item) => item.id === activeAgent.value?.id)
        ?? available.find((item) => item.chats[server.id].conversationId === previous) ?? available[0];
      if (!first) throw new Error('这台服务器没有可以导入的 Agent。');
      await select(first.id, first.id === activeAgent.value?.id);
    } else if (activeServer.value?.id === server.id) {
      await select(activeAgent.value?.id, true);
    }
  }

  async function disconnect() {
    target = undefined;
    ++connectionGeneration;
    ++selectionGeneration;
    opening = undefined;
    releaseTransport();
    if (attemptingServer.value) tokens.delete(attemptingServer.value);
    attemptingServer.value = null;
    nativePort = undefined;
    status.value = 'offline';
    loading.value = false;
    error.value = '';
    if (native) await queueTunnel(() => invoke('disconnect_ssh')).catch(() => {});
  }

  const watchdog = window.setInterval(async () => {
    const onTarget = target;
    const server = servers.value.find(({ id }) => id === onTarget);
    if (!native || !server || opening || !tokens.has(server.id)) return;
    try {
      const health = await invoke<{ localPort: number | null; error: string | null }>('ssh_status');
      if (target !== onTarget || opening) return;
      if (!transport || health.localPort !== nativePort) {
        const link = await openServer(server, true);
        if (link && activeServer.value?.id === server.id) await select(activeAgent.value?.id, true);
      }
    } catch (cause) {
      error.value = messageFor(cause);
    }
  }, 2750);
  onUnmounted(() => {
    window.clearInterval(watchdog);
    void disconnect();
  });

  async function send(text: string) {
    const id = conversationId.value;
    const link = transport;
    if (!id || !ready.value || !link || sending.value) return false;
    const request = pending.value ?? { conversationId: id, clientMessageId: crypto.randomUUID(), text };
    if (!request.text.trim()) return false;
    unacknowledged.set(id, request);
    sending.value = true;
    error.value = '';
    try {
      await link.rpc.chat.send.mutate(request, { signal: AbortSignal.timeout(10_000) });
      unacknowledged.delete(id);
      return true;
    } catch (cause) {
      if ((cause as { data?: { code?: string } })?.data?.code) unacknowledged.delete(id);
      throw cause;
    } finally {
      sending.value = false;
    }
  }

  async function cancel() {
    if (ready.value && transport && conversationId.value && currentRun.value) {
      await transport.rpc.chat.cancel.mutate({ conversationId: conversationId.value, runId: currentRun.value.id }, { signal: AbortSignal.timeout(10_000) });
    }
  }

  return {
    servers, agents, activeAgent, activeServer, agentStatus, ready, error, timeline, currentRun, loading, sending,
    attemptingServer, status, pending, workspaceRoots, tokens, saveAgent, saveServer, authorize, disconnect, select, send, cancel,
  };
}
