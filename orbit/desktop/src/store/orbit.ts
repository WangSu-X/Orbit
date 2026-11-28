import { computed, onMounted, onUnmounted, reactive, ref, shallowReactive, watch } from 'vue';

import { passwordChangedCloseCode } from '@orbit/host/protocol';
import type { Agent, ChatPreview, RunState, Session, Timeline, TimelineEvent } from '@orbit/host/protocol';

import { normalizeFingerprint, normalizeServerAddress } from '../api/address';
import { rpcLink } from '../api/orbit';
import { removeServerCredential, saveServerCredential, savedServerCredentials } from './accounts';
import { messageFor } from '../utils/errors';
import { agentSettings, loadCatalog, saveCatalog, signature } from './catalog';
import type { AgentInput, LocalAgent, ServerInput, ServerProfile } from './catalog';

const blankTimeline = (): Timeline => ({ messages: [], runs: [], tools: [], lastSeq: 0, before: null });

type Link = ReturnType<typeof rpcLink> & {
  password: string;
  supportsSettings: boolean;
  supportsRemoval: boolean;
  verified: boolean;
  fingerprint?: string;
  transportError?: string;
  opening?: Promise<Link>;
};
type Status = 'offline' | 'connecting' | 'online' | 'reconnecting';

export function useOrbit(accountId: string) {
  const catalog = reactive(loadCatalog(accountId));
  watch(catalog, () => saveCatalog(accountId, catalog), { deep: true, flush: 'sync' });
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
  const sessions = ref<Session[]>([]);
  const sessionId = ref<string>();
  const activeSession = computed(() => sessions.value.find(({ id }) => id === sessionId.value));
  const currentRun = computed(() => timeline.value.runs.find(({ state, external }) => state === 'running' && !external));
  const externalRunning = computed(() => timeline.value.runs.some(({ state, external }) => state === 'running' && external));
  const activeChatKey = computed(() => activeServer.value && conversationId.value && sessionId.value
    ? `${activeServer.value.id}:${conversationId.value}:${sessionId.value}` : '');
  const continued = shallowReactive(new Set<string>());
  const watchOnly = computed(() => activeSession.value?.canContinue === false
    || Boolean((activeSession.value?.attached || activeSession.value?.source === 'codex') && !continued.has(activeChatKey.value)));
  const historyLoading = ref(false);
  const sessionOnline = ref(false);
  const cache = new Map<string, Timeline>();
  const unacknowledged = shallowReactive(new Map<string, {
    conversationId: string; sessionId: string; clientMessageId: string; text: string; continueImported: boolean;
  }>());
  const requestsInFlight = shallowReactive(new Set<string>());
  const runProgress = shallowReactive(new Map<string, { state: RunState; startedAt: number }>());
  const runSubscriptions = new Map<string, { unsubscribe: () => void }>();
  const sending = computed(() => requestsInFlight.has(activeChatKey.value));
  const pending = computed(() => unacknowledged.get(activeChatKey.value));
  const agentStatus = computed(() => activeServer.value ? computeStatus(activeServer.value.id) : 'offline');
  const ready = computed(() => sessionOnline.value && agentStatus.value === 'online' && !loading.value);
  const workspaceRoots = shallowReactive(new Map<string, string>());

  const links = new Map<string, Link>();
  const creatingAgents = new Map<string, number>();
  const removedAgents = new Set<string>();
  let selectionGeneration = 0;
  let sessionGeneration = 0;
  let subscription: { unsubscribe: () => void } | undefined;

  onMounted(() => {
    const credentials = savedServerCredentials(accountId);
    for (const server of servers.value) {
      const credential = credentials[server.id];
      if (!credential) continue;
      if (credential.fingerprint !== server.fingerprint) {
        computeErrors.set(server.id, '服务器证书已变更，请重新验证并连接。');
        continue;
      }
      void openServer(server, credential.password)
        .then(() => {
          if (activeServer.value?.id === server.id) return select(catalog.selectedId, true);
        })
        .catch((cause) => { computeErrors.set(server.id, messageFor(cause)); });
    }
  });

  function computeName(id: string | null) {
    return servers.value.find((item) => item.id === id)?.name ?? '';
  }

  function computeStatus(id: string): Status {
    return statuses.get(id) ?? 'offline';
  }

  function agentRunState(agent: LocalAgent): RunState | undefined {
    if (!agent.serverId) return;
    const chat = agent.chats[agent.serverId];
    if (!chat) return;
    const prefix = `${agent.serverId}:${chat.conversationId}:`;
    if ([...requestsInFlight].some((key) => key.startsWith(prefix))) return 'running';
    let latest: { state: RunState; startedAt: number } | undefined;
    for (const [key, progress] of runProgress) {
      if (!key.startsWith(prefix)) continue;
      if (progress.state === 'running') return 'running';
      if (!latest || progress.startedAt >= latest.startedAt) latest = progress;
    }
    if (activeAgent.value?.id === agent.id && sessionOnline.value && (currentRun.value || externalRunning.value)) return 'running';
    return latest?.state;
  }

  function monitorRun(serverId: string, link: Link, request: { conversationId: string; sessionId: string }, key: string, runId: string, lastSeq: number, startedAt: number) {
    runSubscriptions.get(key)?.unsubscribe();
    runProgress.set(key, { state: 'running', startedAt });
    const monitor = link.rpc.chat.events.subscribe({ ...request, lastEventId: String(lastSeq) }, {
      onData({ data: { data } }) {
        if (data.type !== 'run' || data.run.id !== runId || data.run.state === 'running') return;
        if (runSubscriptions.get(key) !== monitor) return;
        runProgress.set(key, { state: data.run.state, startedAt });
        runSubscriptions.delete(key);
        monitor.unsubscribe();
        if (links.get(serverId) === link) {
          void link.rpc.agents.list.query(undefined, { signal: AbortSignal.timeout(6500) })
            .then((items) => {
              if (links.get(serverId) === link) importAgents(serverId, items);
            }).catch(() => {});
        }
      },
      onError() {
        if (runSubscriptions.get(key) !== monitor) return;
        runSubscriptions.delete(key);
        runProgress.delete(key);
      },
    });
    runSubscriptions.set(key, monitor);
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

  function updatePreview(chat: NonNullable<LocalAgent['chats'][string]>, preview: ChatPreview | undefined) {
    if (!preview || (chat.preview && chat.preview.createdAt > preview.createdAt)) return;
    const text = preview.text.trim().replace(/\s+/g, ' ').slice(0, 240);
    if (text && (chat.preview?.text !== text || chat.preview.createdAt !== preview.createdAt)) {
      chat.preview = { text, createdAt: preview.createdAt };
    }
  }

  function importAgents(serverId: string, remoteAgents: Agent[]) {
    for (const remote of remoteAgents) {
      if (removedAgents.has(remote.id)) continue;
      const existing = agents.value.find((item) => item.chats[serverId]?.conversationId === remote.conversationId || item.id === remote.id);
      const settings = agentSettings({ ...remote, backend: 'codex' });
      const chat = { conversationId: remote.conversationId, applied: signature(settings), preview: remote.preview };
      if (existing) {
        existing.chats[serverId] ??= chat;
        updatePreview(existing.chats[serverId], remote.preview);
      } else {
        catalog.agents.push({ ...settings, id: remote.id, createdAt: remote.createdAt, serverId, chats: { [serverId]: chat } });
      }
    }
  }

  watch(() => {
    if (currentRun.value || !activeChatKey.value) return;
    return timeline.value.messages.findLast(({ text }) => text.trim());
  }, (message) => {
    const agent = activeAgent.value;
    if (message && agent?.serverId && agent.chats[agent.serverId]) updatePreview(agent.chats[agent.serverId], message);
  });

  function unsubscribe() {
    subscription?.unsubscribe();
    subscription = undefined;
  }

  function releaseTransport(id: string, message?: string) {
    const link = links.get(id);
    for (const [key, monitor] of runSubscriptions) {
      if (!key.startsWith(id + ':')) continue;
      runSubscriptions.delete(key);
      runProgress.delete(key);
      monitor.unsubscribe();
    }
    links.delete(id);
    statuses.delete(id);
    if (message) computeErrors.set(id, message);
    else computeErrors.delete(id);
    if (activeServer.value?.id === id) {
      ++selectionGeneration;
      ++sessionGeneration;
      unsubscribe();
      sessionOnline.value = false;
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
        link.supportsRemoval = Boolean(health.agentRemoval);
        workspaceRoots.set(server.id, health.workspaceRoot);
        passwordMinimums.set(server.id, health.passwordMinLength);
        if (items) importAgents(server.id, items);
        statuses.set(server.id, 'online');
        computeErrors.delete(server.id);
        return link;
      } catch (cause) {
        const message = deadline.aborted
          ? link.transportError || '连接超时。请确认服务器地址、服务状态和证书。'
          : messageFor(cause);
        if (links.get(server.id) === link) releaseTransport(server.id, message);
        throw new Error(message);
      } finally {
        link.opening = undefined;
      }
    })();
    link.opening = operation;
    return operation;
  }

  function openServer(server: ServerProfile, password: string, loadAgents = true) {
    const existing = links.get(server.id);
    if (existing?.password === password && existing.fingerprint === server.fingerprint) {
      return existing.opening ?? Promise.resolve(existing);
    }
    if (existing) releaseTransport(server.id);
    computeErrors.delete(server.id);
    statuses.set(server.id, 'connecting');
    const link: Link = {
      ...rpcLink(server.address, password, server.fingerprint, {
        open() {
          link.transportError = undefined;
          if (links.get(server.id) !== link || !link.verified || link.opening) return;
          void verifyServer(server, link, false).then(() => {
            if (!subscription && !loading.value && activeServer.value?.id === server.id) {
              void select(activeAgent.value?.id, true);
            }
          }).catch(() => {});
        },
        close(cause) {
          if (links.get(server.id) !== link) return;
          if (cause?.message) link.transportError = cause.message;
          if (cause?.code === passwordChangedCloseCode) {
            releaseTransport(server.id, '密码已修改，请重新连接。');
          } else if (link.verified) {
            statuses.set(server.id, 'reconnecting');
          }
        },
      }),
      password, fingerprint: server.fingerprint, verified: false, supportsSettings: false, supportsRemoval: false,
    };
    links.set(server.id, link);
    return verifyServer(server, link, loadAgents);
  }

  function currentTarget() {
    const server = activeServer.value;
    const id = conversationId.value;
    const link = server && links.get(server.id);
    if (!server || !id || !link) throw new Error('请先连接 Agent。');
    return { server, link, conversationId: id };
  }

  function mergePage(older: Timeline, newer: Timeline): Timeline {
    const messages = new Map(older.messages.map((item) => [item.id, item]));
    for (const item of newer.messages) messages.set(item.id, item);
    const runs = new Map(older.runs.map((item) => [item.id, item]));
    for (const item of newer.runs) runs.set(item.id, item);
    const tools = new Map(older.tools.map((item) => [item.id, item]));
    for (const item of newer.tools) tools.set(item.id, item);
    return {
      messages: [...messages.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      runs: [...runs.values()], tools: [...tools.values()],
      lastSeq: newer.lastSeq, before: older.before,
    };
  }

  function replaceTimeline(next: Timeline) {
    timeline.value = next;
    if (activeChatKey.value) cache.set(activeChatKey.value, timeline.value);
  }

  async function fillGap(latest: Timeline, previous: Timeline | undefined, fetch: (before: NonNullable<Timeline['before']>) => Promise<Timeline>, isCurrent: () => boolean) {
    let joined = latest;
    if (!previous?.messages.length) return joined;
    const previousIds = new Set(previous.messages.map(({ id }) => id));
    const overlaps = () => joined.messages.some(({ id }) => previousIds.has(id));
    while (joined.before && !overlaps()) {
      const page = await fetch(joined.before);
      if (!isCurrent()) return joined;
      joined = mergePage(page, joined);
    }
    const first = joined.messages[0];
    const prevFirst = previous.messages[0];
    return overlaps() && prevFirst && first && prevFirst.createdAt <= first.createdAt ? mergePage(previous, joined) : joined;
  }

  async function openSession(id: string) {
    const target = currentTarget();
    const generation = ++sessionGeneration;
    const { server, link, conversationId } = target;
    const isCurrent = () => generation === sessionGeneration && activeChatKey.value === `${server.id}:${conversationId}:${id}`
      && links.get(server.id) === link;
    unsubscribe();
    sessionOnline.value = false;
    sessionId.value = id;
    historyLoading.value = false;
    loading.value = true;
    error.value = '';
    const key = activeChatKey.value;
    const previous = cache.get(key);
    timeline.value = previous ?? blankTimeline();
    try {
      const input = { conversationId, sessionId: id };
      const latest = await link.rpc.chat.snapshot.query(input, { signal: AbortSignal.timeout(12_000) });
      if (!isCurrent()) return;
      const joined = await fillGap(latest, previous, (before) =>
        link.rpc.chat.snapshot.query({ ...input, before }, { signal: AbortSignal.timeout(12_000) }), isCurrent);
      if (!isCurrent()) return;
      replaceTimeline(joined);
      subscription = link.rpc.chat.events.subscribe({ ...input, lastEventId: String(latest.lastSeq) }, {
        onData(event) { if (isCurrent()) apply(event.data); },
        onError(cause) { if (isCurrent()) error.value = messageFor(cause); },
      });
      sessionOnline.value = true;
    } catch (cause) {
      if (isCurrent()) {
        error.value = messageFor(cause);
        if (!previous) sessionId.value = undefined;
      }
    } finally {
      if (generation === sessionGeneration) loading.value = false;
    }
  }

  async function select(id: string | null | undefined = catalog.selectedId, retain = false) {
    const generation = ++selectionGeneration;
    ++sessionGeneration;
    unsubscribe();
    sessionOnline.value = false;
    if (!retain || catalog.selectedId !== id) {
      sessionId.value = undefined;
      conversationId.value = undefined;
      sessions.value = [];
      timeline.value = blankTimeline();
    }
    catalog.selectedId = id ?? null;
    loading.value = false;
    historyLoading.value = false;
    const agent = activeAgent.value;
    const server = activeServer.value;
    if (!agent || !server) return;
    const link = links.get(server.id);
    if (!link) return;
    const requested = agentSettings(agent);
    loading.value = true;
    error.value = '';
    const isCurrent = () => generation === selectionGeneration && activeAgent.value?.id === agent.id && !removedAgents.has(agent.id)
      && activeServer.value?.id === server.id && links.get(server.id) === link;

    try {
      await link.opening;
      if (!isCurrent()) return;
      let chat = agent.chats[server.id];
      if (!chat) {
        creatingAgents.set(agent.id, (creatingAgents.get(agent.id) ?? 0) + 1);
        try {
          const remote = await link.rpc.agents.create.mutate({ ...requested, clientAgentId: agent.id }, { signal: AbortSignal.timeout(7000) });
          chat = { conversationId: remote.conversationId, applied: signature(requested) };
          if (servers.value.some((item) => item.id === server.id)) agent.chats[server.id] = chat;
        } finally {
          const remaining = (creatingAgents.get(agent.id) ?? 1) - 1;
          if (remaining) creatingAgents.set(agent.id, remaining);
          else creatingAgents.delete(agent.id);
        }
      }
      const selection = chat;
      async function saveSettings() {
        if (!isCurrent() || selection.applied === signature(requested)) return;
        if (!link?.supportsSettings) throw new Error('此服务器需要升级 Orbit Host 才能同步 Agent 配置。');
        try {
          await link.rpc.agents.update.mutate({ ...requested, conversationId: selection.conversationId }, { signal: AbortSignal.timeout(7000) });
          selection.applied = signature(requested);
          if (isCurrent() && error.value === '当前回合结束后会同步 Agent 的新配置。') error.value = '';
        } catch (cause) {
          if ((cause as { data?: { code?: string } }).data?.code !== 'CONFLICT') throw cause;
          if (!isCurrent()) return;
          error.value = '当前回合结束后会同步 Agent 的新配置。';
          window.setTimeout(() => { void saveSettings().catch((failure) => { if (isCurrent()) error.value = messageFor(failure); }); }, 2000);
        }
      }
      await saveSettings();
      const listed = await link.rpc.sessions.list.query({ conversationId: chat.conversationId }, { signal: AbortSignal.timeout(8000) });
      if (!isCurrent()) return;
      conversationId.value = chat.conversationId;
      sessions.value = listed;
      const selected = listed.find(({ id }) => id === chat.sessionId) ?? listed[0];
      if (selected) await openSession(selected.id);
    } catch (cause) {
      if (isCurrent()) error.value = messageFor(cause);
    } finally {
      if (isCurrent()) loading.value = false;
    }
  }

  async function switchSession(id: string) {
    if (!sessions.value.some((item) => item.id === id)) return;
    const { server } = currentTarget();
    const chat = activeAgent.value?.chats[server.id];
    if (chat) chat.sessionId = id;
    await openSession(id);
  }

  async function discoverSessions(cursor?: string) {
    const { link, conversationId } = currentTarget();
    return link.rpc.sessions.discover.query({ conversationId, cursor }, { signal: AbortSignal.timeout(12_000) });
  }

  async function addSession(choice: { title: string } | { threadId: string }) {
    const { link, conversationId } = currentTarget();
    const generation = selectionGeneration;
    const added = 'title' in choice
      ? await link.rpc.sessions.create.mutate({ conversationId, ...choice }, { signal: AbortSignal.timeout(10_000) })
      : await link.rpc.sessions.attach.mutate({ conversationId, ...choice }, { signal: AbortSignal.timeout(12_000) });
    if (generation !== selectionGeneration) return;
    if (!sessions.value.some(({ id }) => id === added.id)) sessions.value.push(added);
    await switchSession(added.id);
  }

  async function loadOlder() {
    const before = timeline.value.before;
    const id = sessionId.value;
    if (!before || !id || !ready.value || historyLoading.value) return false;
    const { link, conversationId } = currentTarget();
    const generation = sessionGeneration;
    historyLoading.value = true;
    try {
      const page = await link.rpc.chat.snapshot.query({ conversationId, sessionId: id, before }, { signal: AbortSignal.timeout(12_000) });
      if (generation !== sessionGeneration) return false;
      replaceTimeline(mergePage(page, timeline.value));
      return page.messages.length > 0;
    } finally {
      if (generation === sessionGeneration) historyLoading.value = false;
    }
  }

  let refreshing = false;
  const refreshTimer = window.setInterval(async () => {
    if (refreshing || !ready.value || activeSession.value?.source !== 'codex' || currentRun.value) return;
    const generation = sessionGeneration;
    const id = activeSession.value.id;
    refreshing = true;
    try {
      const { link, conversationId } = currentTarget();
      const fetch = (before?: NonNullable<Timeline['before']>) =>
        link.rpc.chat.snapshot.query({ conversationId, sessionId: id, before }, { signal: AbortSignal.timeout(12_000) });
      const isCurrent = () => generation === sessionGeneration;
      const latest = await fetch();
      if (!isCurrent()) return;
      const page = await fillGap(latest, timeline.value, fetch, isCurrent);
      if (!isCurrent()) return;
      const external = new Set(page.runs.filter(({ external }) => external).map(({ id }) => id));
      const existing = timeline.value;
      replaceTimeline(mergePage(existing, {
        messages: page.messages.filter(({ runId }) => external.has(runId)),
        runs: page.runs.filter(({ id }) => external.has(id)),
        tools: page.tools.filter(({ runId }) => external.has(runId)),
        lastSeq: existing.lastSeq, before: existing.before,
      }));
    } catch (cause) {
      if (generation === sessionGeneration) error.value = messageFor(cause);
    } finally { refreshing = false; }
  }, 4000);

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

  async function removeAgent(id: string) {
    const agent = agents.value.find((item) => item.id === id);
    if (!agent || removedAgents.has(id)) return;
    if (creatingAgents.has(id)) throw new Error('Agent 正在创建，请稍后再删除。');
    const targets = servers.value.flatMap((server) => {
      const chat = agent.chats[server.id];
      if (!chat) return [];
      const link = links.get(server.id);
      if (!link || computeStatus(server.id) !== 'online') throw new Error(`请先连接 Compute「${server.name}」。`);
      if (!link.supportsRemoval) throw new Error(`请先更新 Compute「${server.name}」的 Orbit Host。`);
      return [{ link, conversationId: chat.conversationId }];
    });
    removedAgents.add(id);
    try {
      for (const { link, conversationId } of targets) {
        await link.rpc.agents.remove.mutate({ conversationId }, { signal: AbortSignal.timeout(7000) });
      }
    } catch (cause) {
      removedAgents.delete(id);
      throw cause;
    }
    catalog.agents = catalog.agents.filter((item) => item.id !== id);
    for (const [serverId, { conversationId }] of Object.entries(agent.chats)) {
      for (const key of runProgress.keys()) {
        if (key.startsWith(`${serverId}:${conversationId}:`)) runProgress.delete(key);
      }
    }
    if (catalog.selectedId === id) await select(catalog.agents[0]?.id ?? null);
  }

  function forgetServer(id: string) {
    releaseTransport(id);
    workspaceRoots.delete(id);
    passwordMinimums.delete(id);
    for (const agent of agents.value) delete agent.chats[id];
  }

  async function removeServer(id: string) {
    const wasActive = activeServer.value?.id === id;
    forgetServer(id);
    await removeServerCredential(accountId, id);
    for (const agent of agents.value) {
      if (agent.serverId !== id) continue;
      agent.serverId = null;
      agent.cwd = '';
    }
    catalog.servers = servers.value.filter((item) => item.id !== id);
    if (wasActive) await select();
  }

  async function saveServer(input: ServerInput, password: string, id?: string) {
    const existing = servers.value.find((item) => item.id === id);
    const address = normalizeServerAddress(input.address);
    const fingerprint = normalizeFingerprint(input.fingerprint || '', address);
    const profile = { name: input.name.trim() || new URL(address).host, address, fingerprint };
    if (servers.value.some((other) => other.id !== id && other.address === address)) throw new Error('该服务器已添加。');
    if (existing?.address === address) {
      if (existing.fingerprint !== fingerprint) await authorize(existing, password, fingerprint);
      Object.assign(existing, profile);
      return existing.id;
    }

    if (password.length < 4 || password.length > 256) throw new Error('请输入服务器密码。');
    const server = { ...profile, id: crypto.randomUUID() };
    let remoteAgents: Agent[];
    try {
      const link = await openServer(server, password, false);
      remoteAgents = await link.rpc.agents.list.query(undefined, { signal: AbortSignal.timeout(6500) });
    } catch (cause) {
      forgetServer(server.id);
      throw cause;
    }

    if (existing) {
      const wasActive = activeServer.value?.id === existing.id;
      const remoteConversations = new Set(remoteAgents.map(({ conversationId }) => conversationId));
      for (const agent of agents.value) {
        const previous = agent.chats[existing.id];
        const matches = previous && remoteConversations.has(previous.conversationId);
        if (matches) agent.chats[server.id] = previous;
        if (agent.serverId !== existing.id) continue;
        agent.serverId = server.id;
        if (!matches) agent.cwd = '';
      }
      forgetServer(existing.id);
      await removeServerCredential(accountId, existing.id);
      catalog.servers = servers.value.map((item) => item.id === existing.id ? server : item);
      importAgents(server.id, remoteAgents);
      if (wasActive) await select();
    } else {
      catalog.servers.push(server);
      importAgents(server.id, remoteAgents);
    }
    await saveServerCredential(accountId, server.id, password, fingerprint);
    return server.id;
  }

  async function authorize(server: ServerProfile, password: string, fingerprint: string | undefined) {
    if (password.length < 4 || password.length > 256) throw new Error('请输入服务器密码。');
    await openServer({ ...server, fingerprint }, password);
    await saveServerCredential(accountId, server.id, password, fingerprint);
    server.fingerprint = fingerprint;
    if (activeServer.value?.id === server.id) await select(activeAgent.value?.id, true);
  }

  async function importFrom(server: ServerProfile) {
    const link = links.get(server.id);
    if (!link) throw new Error('请先连接 Compute。');
    const items = await link.rpc.agents.list.query(undefined, { signal: AbortSignal.timeout(6500) });
    if (links.get(server.id) !== link) return;
    importAgents(server.id, items);
    const available = agents.value.filter((item) => item.serverId === server.id && item.chats[server.id]);
    const first = available.find((item) => item.id === activeAgent.value?.id)
      ?? available.find((item) => item.chats[server.id].conversationId === catalog.legacyConversation) ?? available[0];
    if (!first) throw new Error('这台服务器没有可以导入的 Agent。');
    await select(first.id, first.id === activeAgent.value?.id);
  }

  async function changePassword(server: ServerProfile, password: string) {
    const link = links.get(server.id);
    if (!link || computeStatus(server.id) !== 'online') throw new Error('请先连接 Compute。');
    await link.rpc.changePassword.mutate({ password }, { signal: AbortSignal.timeout(6500) });
    if (links.get(server.id) !== link) return;
    releaseTransport(server.id);
    try { await authorize(server, password, server.fingerprint); }
    catch (cause) { throw new Error(`密码已修改，重新连接失败。${messageFor(cause)}`); }
  }

  onUnmounted(() => {
    window.clearInterval(refreshTimer);
    ++selectionGeneration;
    ++sessionGeneration;
    for (const id of links.keys()) releaseTransport(id);
  });

  async function send(text: string) {
    const id = conversationId.value;
    const selected = sessionId.value;
    const server = activeServer.value;
    const link = server && links.get(server.id);
    const key = activeChatKey.value;
    if (!id || !selected || !server || !ready.value || !link || sending.value || watchOnly.value || externalRunning.value) return false;
    const request = pending.value ?? {
      conversationId: id, sessionId: selected, clientMessageId: crypto.randomUUID(), text,
      continueImported: continued.has(key),
    };
    if (!request.text.trim()) return false;
    const lastSeq = timeline.value.lastSeq;
    const startedAt = Date.now();
    unacknowledged.set(key, request);
    requestsInFlight.add(key);
    error.value = '';
    try {
      const { runId } = await link.rpc.chat.send.mutate(request, { signal: AbortSignal.timeout(10_000) });
      if (links.get(server.id) === link) {
        const run = cache.get(key)?.runs.find((item) => item.id === runId);
        if (run && run.state !== 'running') runProgress.set(key, { state: run.state, startedAt });
        else monitorRun(server.id, link, { conversationId: id, sessionId: selected }, key, runId, lastSeq, startedAt);
      }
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
    if (ready.value && link && conversationId.value && sessionId.value && currentRun.value) {
      await link.rpc.chat.cancel.mutate({ conversationId: conversationId.value, sessionId: sessionId.value, runId: currentRun.value.id }, { signal: AbortSignal.timeout(10_000) });
    }
  }

  return {
    servers, agents, activeAgent, activeServer, agentStatus, ready, error, timeline, currentRun, loading, sending,
    pending, workspaceRoots, passwordMinimums, computeErrors, computeName, computeStatus, agentRunState,
    saveAgent, removeAgent, saveServer, removeServer,
    authorize, importFrom, changePassword, disconnect: releaseTransport, select, send, cancel,
    sessions, activeSession, activeChatKey, historyLoading, externalRunning, watchOnly,
    switchSession, discoverSessions, addSession, loadOlder,
    continueSession: () => {
      if (activeSession.value?.canContinue !== false) continued.add(activeChatKey.value);
    },
    watchSession: () => continued.delete(activeChatKey.value),
  };
}

export type OrbitStore = ReturnType<typeof useOrbit>;
