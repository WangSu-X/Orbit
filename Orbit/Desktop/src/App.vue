<script setup lang="ts">
import {
  ArrowDown, ArrowRight, ArrowUp, Bot, Check, ChevronLeft, ChevronRight, CircleAlert, Clock,
  Download, LogOut, MessageSquare, Monitor, Orbit, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen,
  Plus, Search, Settings, Settings2, Square, Terminal, X,
} from 'lucide-vue-next';
import { computed, nextTick, onUnmounted, reactive, ref, watch } from 'vue';

import type { CodexSession } from '@orbit/host/protocol';

import MarkdownMessage from './MarkdownMessage.vue';
import RunTools from './RunTools.vue';
import { emptyAgent, emptyServer, normalizeServerAddress, serverAddress } from './catalog';
import type { ServerProfile } from './catalog';
import { messageFor, useOrbit } from './orbit';

const props = defineProps<{ accountId: string; username: string }>();
const emit = defineEmits<{ signOut: [] }>();
const orbit = useOrbit(props.accountId);
const {
  servers, agents, activeAgent, activeServer, agentStatus, ready, error, timeline, currentRun,
  loading, sending, pending, workspaceRoots, computeStatus, computeErrors, passwordMinimums,
  sessions, activeSession, activeChatKey, historyLoading, externalRunning, watchOnly,
} = orbit;
type Page = 'chats' | 'agents' | 'compute' | 'settings';
type Panel = 'agent' | 'remove-agent' | 'server' | 'remove-server' | 'access' | 'password' | 'sessions';
type AccessMode = 'chat' | 'connect' | 'import';
const pages = [
  { id: 'chats', label: '对话', icon: MessageSquare },
  { id: 'agents', label: 'Agents', icon: Bot },
  { id: 'compute', label: 'Compute', icon: Monitor },
] as const;
const page = ref<Page>('chats');
const agentSearch = ref('');
const computeSearch = ref('');
const visibleServers = computed(() => {
  const query = computeSearch.value.trim().toLowerCase();
  return servers.value.filter(({ name, address }) => name.toLowerCase().includes(query) || address.toLowerCase().includes(query));
});
const visibleAgents = computed(() => {
  const query = agentSearch.value.trim().toLowerCase();
  if (!query) return agents.value;
  return agents.value.filter((item) => [item.name, item.instructions, computeName(item.serverId), 'Codex CLI']
    .some((value) => value.toLowerCase().includes(query)));
});
const dialog = ref<HTMLDialogElement>();
const panel = ref<Panel>('agent');
const dialogError = ref('');
const saving = ref(false);
const agent = reactive({ ...emptyAgent });
const server = reactive({ ...emptyServer });
const agentId = ref<string>();
const agentHasAdvanced = ref(false);
const serverId = ref<string>();
const editingServer = computed(() => servers.value.find(({ id }) => id === serverId.value));
const needsServerPassword = computed(() => {
  try { return normalizeServerAddress(server.address) !== editingServer.value?.address; }
  catch { return true; }
});
const previouslyConfiguredServer = ref<string | null>(null);
const serverBack = ref<'agent' | 'compute'>('compute');
const accessMode = ref<AccessMode>('chat');
const accessTarget = ref<ServerProfile>();
const password = ref('');
const confirmPassword = ref('');
const minimumPasswordLength = computed(() => (accessTarget.value && passwordMinimums.get(accessTarget.value.id)) || 4);
const isSidebarExpanded = ref(true);
const conversationSettings = ref<HTMLElement>();
const isConversationSettingsOpen = ref(false);
const isSwitchingSession = ref(false);
const detailsPreference = reactive(new Map<string, boolean>());
const wideWindow = window.matchMedia('(min-width: 901px)');
const isWideWindow = ref(wideWindow.matches);
function updateWindowWidth(event: MediaQueryListEvent) {
  isWideWindow.value = event.matches;
}
wideWindow.addEventListener('change', updateWindowWidth);
onUnmounted(() => wideWindow.removeEventListener('change', updateWindowWidth));
const accountInitial = computed(() => Array.from(props.username)[0]?.toUpperCase() || 'O');
const scrollArea = ref<HTMLDivElement>();
const pinnedToBottom = ref(true);
const scrollPositions = new Map<string, { top: number; pinned: boolean }>();
const foundSessions = ref<CodexSession[]>([]);
const sessionCursor = ref<string | null>(null);
const discovering = ref(false);
const searchedSessions = ref(false);
const sessionTitle = ref('');
const historyError = ref('');
const drafts = reactive(new Map<string, string>());
const draftKey = activeChatKey;
const draft = computed({
  get: () => drafts.get(draftKey.value) ?? '',
  set: (value: string) => { if (draftKey.value) drafts.set(draftKey.value, value); },
});
const retrying = computed(() => Boolean(pending.value));
const canSend = computed(() => ready.value && !sending.value
  && !watchOnly.value && !externalRunning.value && (retrying.value || (!currentRun.value && Boolean(draft.value.trim()))));
const switchingServer = computed(() => Boolean(agentId.value && previouslyConfiguredServer.value && previouslyConfiguredServer.value !== agent.serverId));
const currentWorkspace = computed(() => activeSession.value?.cwd || activeAgent.value?.cwd || (activeServer.value && workspaceRoots.get(activeServer.value.id)) || '');
const connectionLabel = computed(() => ({
  offline: '未连接', connecting: '正在连接', online: '已连接', reconnecting: '正在重连',
})[agentStatus.value]);
const connecting = computed(() => loading.value || agentStatus.value === 'connecting' || agentStatus.value === 'reconnecting');
const isRunning = computed(() => Boolean(currentRun.value) || externalRunning.value);
const latestRun = computed(() => timeline.value.runs.at(-1));
const hasExecutionDetails = computed(() => isRunning.value || timeline.value.tools.length > 0);
const isDetailsExpanded = computed(() => detailsPreference.get(activeChatKey.value)
  ?? (isWideWindow.value && hasExecutionDetails.value));
const executionStatus = computed(() => {
  if (isRunning.value) return '执行中';
  if (!latestRun.value) return connectionLabel.value;
  return { running: '执行中', completed: '已完成', failed: '执行失败', interrupted: '已停止' }[latestRun.value.state];
});
const executionPermission = computed(() => {
  if (activeSession.value?.canContinue === false) return '只读历史';
  return activeAgent.value?.mode === 'workspace-write' ? '可写工作目录' : '只读';
});
const sessionStatus = computed(() => isRunning.value ? '执行中' : loading.value ? '正在加载' : '当前 Session');
const turns = computed(() => {
  const data = new Map(timeline.value.runs.map((run) => [run.id, { ...run, messages: [] as typeof timeline.value.messages, tools: [] as typeof timeline.value.tools }]));
  for (const message of timeline.value.messages) data.get(message.runId)?.messages.push(message);
  for (const tool of timeline.value.tools) data.get(tool.runId)?.tools.push(tool);
  const order = new Set(timeline.value.messages.map(({ runId }) => runId));
  return Array.from(order, (id) => data.get(id)).filter((turn) => turn !== undefined);
});
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' });
const dayFormat = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
const firstMessagesOfDay = computed(() => {
  const firstMessages = new Map<string, string>();
  let previousDay = '';
  for (const turn of turns.value) {
    for (const message of turn.messages) {
      const date = new Date(message.createdAt);
      const day = dayFormat.format(date);
      if (day !== previousDay) firstMessages.set(message.id, dateFormat.format(date));
      previousDay = day;
    }
  }
  return firstMessages;
});
const title = computed(() => {
  if (panel.value === 'agent') return agentId.value ? 'Agent 设置' : '新建 Agent';
  if (panel.value === 'remove-agent') return '删除 Agent';
  if (panel.value === 'server') return serverId.value ? '编辑 Compute' : '添加 Compute';
  if (panel.value === 'remove-server') return '删除 Compute';
  if (panel.value === 'password') return '修改服务器密码';
  if (panel.value === 'sessions') return '选择 Session';
  return accessMode.value === 'import' ? '导入 Agent' : '连接 Compute';
});

function computeName(id: string | null) {
  return servers.value.find((item) => item.id === id)?.name ?? '';
}

function navigate(next: Page) {
  if (next === page.value) return;
  closeConversationSettings();
  if (page.value === 'chats') saveScroll(activeChatKey.value);
  page.value = next;
  if (next === 'chats') restoreScroll(activeChatKey.value);
}

function closeConversationSettings() {
  const settings = conversationSettings.value;
  if (settings?.matches(':popover-open')) settings.hidePopover();
}

async function switchConversationSession(id: string) {
  if (isSwitchingSession.value || id === activeSession.value?.id) return;
  isSwitchingSession.value = true;
  try {
    await orbit.switchSession(id);
    if (activeSession.value?.id === id && ready.value) {
      isSidebarExpanded.value = true;
      closeConversationSettings();
    }
  } catch (cause) { error.value = messageFor(cause); }
  finally { isSwitchingSession.value = false; }
}

function toggleExecutionDetails() {
  detailsPreference.set(activeChatKey.value, !isDetailsExpanded.value);
  closeConversationSettings();
}

function scrollLatest(behavior: ScrollBehavior = 'instant') {
  if (scrollArea.value) scrollArea.value.scrollTo({ top: scrollArea.value.scrollHeight, behavior });
}
function updateScroll() {
  const el = scrollArea.value;
  if (!el) return;
  pinnedToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 74;
  if (el.scrollTop < 30 && !pinnedToBottom.value && !historyError.value) void loadHistory();
}

function saveScroll(key: string) {
  if (key && scrollArea.value) scrollPositions.set(key, { top: scrollArea.value.scrollTop, pinned: pinnedToBottom.value });
}

function restoreScroll(key: string) {
  const position = scrollPositions.get(key);
  pinnedToBottom.value = position?.pinned ?? true;
  void nextTick(() => {
    if (activeChatKey.value !== key) return;
    if (!position || position.pinned) scrollLatest();
    else if (scrollArea.value) scrollArea.value.scrollTop = position.top;
  });
}

async function loadHistory() {
  const area = scrollArea.value;
  if (!area || !ready.value || !timeline.value.before || historyLoading.value) return;
  const key = activeChatKey.value;
  const bounds = area.getBoundingClientRect();
  const anchor = Array.from(area.querySelectorAll<HTMLElement>('[data-message-id]'))
    .find((item) => item.getBoundingClientRect().bottom > bounds.top);
  const anchorId = anchor?.dataset.messageId;
  const anchorTop = anchor?.getBoundingClientRect().top;
  const oldHeight = area.scrollHeight;
  pinnedToBottom.value = false;
  historyError.value = '';
  try {
    const loaded = await orbit.loadOlder();
    await nextTick();
    if (!loaded || activeChatKey.value !== key || scrollArea.value !== area) return;
    const restored = Array.from(area.querySelectorAll<HTMLElement>('[data-message-id]'))
      .find((item) => item.dataset.messageId === anchorId);
    area.scrollTop += restored && anchorTop !== undefined ? restored.getBoundingClientRect().top - anchorTop : area.scrollHeight - oldHeight;
  } catch (cause) { if (activeChatKey.value === key) historyError.value = messageFor(cause); }
}

watch(activeChatKey, (key, old) => {
  saveScroll(old);
  historyError.value = '';
  restoreScroll(key);
}, { flush: 'sync' });
watch(() => [timeline.value.lastSeq, timeline.value.messages.at(-1)?.id, timeline.value.messages.at(-1)?.text, isDetailsExpanded.value, isSidebarExpanded.value], () => {
  if (pinnedToBottom.value) void nextTick(() => scrollLatest());
});

function openPanel(next: Panel) {
  panel.value = next;
  dialogError.value = '';
  void nextTick(() => {
    if (!dialog.value || panel.value !== next) return;
    if (!dialog.value.open) dialog.value.showModal();
    dialog.value.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
  });
}

function editAgent(id?: string) {
  closeConversationSettings();
  const item = agents.value.find((candidate) => candidate.id === id);
  agentId.value = item?.id;
  agentHasAdvanced.value = Boolean(item && (item.cwd || item.mode !== 'read-only'));
  previouslyConfiguredServer.value = item?.serverId ?? null;
  Object.assign(agent, item ? {
    name: item.name, backend: item.backend, serverId: item.serverId, cwd: item.cwd,
    instructions: item.instructions, mode: item.mode,
  } : emptyAgent);
  openPanel('agent');
}

function newAgent() {
  navigate('agents');
  editAgent();
}

function editServer(item?: ServerProfile, back: 'agent' | 'compute' = 'compute') {
  serverId.value = item?.id;
  serverBack.value = back;
  Object.assign(server, item ? { name: item.name, address: serverAddress(item) } : emptyServer);
  password.value = '';
  openPanel('server');
}

function closeDialog() {
  if (!saving.value) {
    password.value = '';
    confirmPassword.value = '';
    dialog.value?.close();
  }
}

function saveAgent() {
  try {
    orbit.saveAgent({ ...agent }, agentId.value);
    if (!agentId.value) agentSearch.value = '';
    closeDialog();
  } catch (cause) { dialogError.value = messageFor(cause); }
}

async function removeAgent() {
  if (!agentId.value || saving.value) return;
  saving.value = true;
  dialogError.value = '';
  try {
    await orbit.removeAgent(agentId.value);
    dialog.value?.close();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

async function saveServer() {
  saving.value = true;
  dialogError.value = '';
  try {
    const id = await orbit.saveServer({ ...server }, password.value, serverId.value);
    if (!serverId.value) computeSearch.value = '';
    password.value = '';
    if (serverBack.value === 'agent' && id !== agent.serverId) {
      agent.serverId = id;
      agent.cwd = '';
    }
    if (serverBack.value === 'agent') openPanel('agent');
    else dialog.value?.close();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

async function removeServer() {
  if (!serverId.value || saving.value) return;
  saving.value = true;
  dialogError.value = '';
  try {
    await orbit.removeServer(serverId.value);
    dialog.value?.close();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

function access(item: ServerProfile, mode: AccessMode = 'chat') {
  accessTarget.value = item;
  accessMode.value = mode;
  password.value = '';
  openPanel('access');
}

async function useCompute(item: ServerProfile, mode: 'connect' | 'import') {
  if (computeStatus(item.id) !== 'online') {
    access(item, mode);
    return;
  }
  try {
    await orbit.importFrom(item);
    navigate('chats');
  } catch (cause) { error.value = messageFor(cause); }
}

function connectAgent() {
  if (!activeServer.value) {
    editAgent(activeAgent.value?.id);
    return;
  }
  if (agentStatus.value === 'online') void orbit.select(activeAgent.value?.id, true);
  else access(activeServer.value);
}

async function connect() {
  if (!accessTarget.value) return;
  saving.value = true;
  dialogError.value = '';
  try {
    await orbit.authorize(accessTarget.value, password.value);
    if (accessMode.value === 'import') {
      await orbit.importFrom(accessTarget.value);
      navigate('chats');
    }
    password.value = '';
    dialog.value?.close();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

function editPassword(server: ServerProfile) {
  accessTarget.value = server;
  password.value = '';
  confirmPassword.value = '';
  openPanel('password');
}

async function changePassword() {
  if (!accessTarget.value) return;
  if (password.value !== confirmPassword.value) {
    dialogError.value = '两次输入的新密码不一致。';
    return;
  }
  saving.value = true;
  dialogError.value = '';
  try {
    await orbit.changePassword(accessTarget.value, password.value);
    password.value = '';
    confirmPassword.value = '';
    dialog.value?.close();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

function openSessions() {
  closeConversationSettings();
  foundSessions.value = [];
  sessionCursor.value = null;
  searchedSessions.value = false;
  sessionTitle.value = '';
  openPanel('sessions');
}

async function searchSessions() {
  discovering.value = true;
  dialogError.value = '';
  try {
    const result = await orbit.discoverSessions(sessionCursor.value ?? undefined);
    if (panel.value !== 'sessions' || !dialog.value?.open) return;
    foundSessions.value.push(...result.sessions.filter((item) => !foundSessions.value.some(({ threadId }) => threadId === item.threadId)));
    sessionCursor.value = result.cursor;
    searchedSessions.value = true;
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { discovering.value = false; }
}

async function selectSession(choice: { id: string } | { title: string } | { threadId: string }) {
  saving.value = true;
  dialogError.value = '';
  try {
    const previousSessionId = activeSession.value?.id;
    if ('id' in choice && choice.id !== previousSessionId) await orbit.switchSession(choice.id);
    if (!('id' in choice)) await orbit.addSession(choice);
    if (ready.value && activeSession.value?.id !== previousSessionId) isSidebarExpanded.value = true;
    dialog.value?.close();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

async function send() {
  if (!canSend.value || !draftKey.value) return;
  const key = draftKey.value;
  const text = draft.value;
  pinnedToBottom.value = true;
  try {
    if (await orbit.send(text) && drafts.get(key) === text) drafts.delete(key);
  } catch (cause) { error.value = messageFor(cause); }
}

function composerKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.isComposing || event.shiftKey || event.altKey) return;
  event.preventDefault();
  void send();
}

async function stop() {
  try { await orbit.cancel(); }
  catch (cause) { error.value = messageFor(cause); }
}

function select(id: string) {
  navigate('chats');
  if (id === activeAgent.value?.id) return;
  closeConversationSettings();
  void orbit.select(id);
}
</script>

<template>
  <div class="orbit-app" :class="{ 'with-sidebar': isSidebarExpanded && page === 'chats' }">
    <nav class="app-nav" aria-label="一级导航">
      <button v-for="item in pages" :key="item.id" type="button" class="nav-item"
        :class="{ 'nav-item--active': page === item.id }" :aria-label="item.label" :title="item.label"
        :aria-current="page === item.id ? 'page' : undefined" @click="navigate(item.id)">
        <component :is="item.icon" :size="19" :stroke-width="1.8" />
      </button>
      <div class="rail-actions">
        <button v-if="page === 'chats'" type="button" class="nav-item sidebar-toggle" aria-controls="chat-sidebar"
          :aria-label="isSidebarExpanded ? '收起二级菜单' : '展开二级菜单'"
          :title="isSidebarExpanded ? '收起二级菜单' : '展开二级菜单'" :aria-expanded="isSidebarExpanded"
          @click="isSidebarExpanded = !isSidebarExpanded">
          <component :is="isSidebarExpanded ? PanelLeftClose : PanelLeftOpen" :size="19" />
        </button>
        <button type="button" class="nav-item account-trigger" :class="{ 'nav-item--active': page === 'settings' }"
          aria-label="设置" title="设置" :aria-current="page === 'settings' ? 'page' : undefined" @click="navigate('settings')">
          <Settings :size="19" :stroke-width="1.8" />
        </button>
      </div>
    </nav>

    <aside v-if="page === 'chats'" v-show="isSidebarExpanded" id="chat-sidebar" class="sidebar" aria-label="二级导航">
      <h2 class="sidebar-title">对话</h2>
      <section class="conversations" aria-label="Agent 私聊">
        <div class="list-heading">
          <h3>私聊</h3>
          <button type="button" class="icon-button" aria-label="新建 Agent" title="新建 Agent" @click="newAgent"><Plus :size="14" /></button>
        </div>
        <nav v-if="agents.length" class="agent-list" aria-label="会话列表">
          <button v-for="item in agents" :key="item.id" type="button" class="agent" :class="{ selected: activeAgent?.id === item.id }"
            :aria-current="activeAgent?.id === item.id ? 'true' : undefined" @click="select(item.id)">
            <span class="agent-avatar"><Bot :size="17" :stroke-width="1.8" /></span>
            <span class="agent-copy">
              <strong>{{ item.name }}</strong>
              <small>{{ computeName(item.serverId) || '待配置 Compute' }}</small>
            </span>
          </button>
        </nav>
        <p v-else class="empty-list">还没有私聊</p>
      </section>
    </aside>

    <main v-if="page === 'chats'" class="workspace">
      <header class="workspace-header chat-header" :aria-label="activeAgent ? activeAgent.name + ' 的私聊' : '对话'">
        <template v-if="activeAgent">
          <h1 class="header-avatar" :title="activeAgent.name">
            <Bot :size="17" aria-hidden="true" /><span class="sr-only">{{ activeAgent.name }}</span>
          </h1>
          <button type="button" class="icon-button conversation-trigger" aria-label="对话设置" title="对话设置"
            aria-haspopup="dialog" :aria-expanded="isConversationSettingsOpen" popovertarget="conversation-settings">
            <Settings :size="18" :stroke-width="1.8" />
          </button>
          <section id="conversation-settings" ref="conversationSettings" class="conversation-settings" popover
            role="dialog" aria-labelledby="conversation-settings-title"
            @toggle="isConversationSettingsOpen = $event.newState === 'open'">
            <header class="conversation-settings-header">
              <div><h2 id="conversation-settings-title">对话设置</h2><p>{{ activeAgent.name }}</p></div>
              <button type="button" class="icon-button" aria-label="关闭对话设置" popovertarget="conversation-settings" popovertargetaction="hide"><X :size="15" /></button>
            </header>
            <h3>Session</h3>
            <ul v-if="sessions.length" class="conversation-sessions" aria-label="当前私聊的 Session">
              <li v-for="item in sessions" :key="item.id">
                <button type="button" class="conversation-session" :aria-current="activeSession?.id === item.id ? 'true' : undefined"
                  :aria-disabled="agentStatus !== 'online' || isSwitchingSession || activeSession?.id === item.id"
                  :disabled="(agentStatus !== 'online' || isSwitchingSession) && activeSession?.id !== item.id"
                  @click="switchConversationSession(item.id)">
                  <span class="session-icon"><Clock :size="15" /></span>
                  <span class="conversation-session-copy"><strong :title="item.title">{{ item.title }}</strong>
                    <small v-if="activeSession?.id === item.id">{{ sessionStatus }}</small>
                    <small v-else-if="item.canContinue === false">只读历史</small></span>
                  <Check v-if="activeSession?.id === item.id" :size="15" />
                  <ChevronRight v-else :size="15" />
                </button>
              </li>
            </ul>
            <p v-else class="form-hint">{{ connecting ? '正在加载 Session…' : '连接 Agent 后可查看 Session。' }}</p>
            <footer class="conversation-settings-actions">
              <button type="button" class="secondary compact" @click="toggleExecutionDetails">
                <component :is="isDetailsExpanded ? PanelRightClose : PanelRightOpen" :size="15" />
                {{ isDetailsExpanded ? '收起执行详情' : '展开执行详情' }}
              </button>
              <button v-if="sessions.length" type="button" class="secondary compact" :disabled="agentStatus !== 'online'" @click="openSessions">管理 Session</button>
              <button type="button" class="icon-button" aria-label="Agent 设置" title="Agent 设置" @click="editAgent(activeAgent.id)"><Settings2 :size="16" /></button>
            </footer>
          </section>
        </template>
        <h1 v-else class="chat-header-title">对话</h1>
      </header>

      <div v-if="error && !dialog?.open" class="banner" role="status">
        <CircleAlert :size="17" /><span>{{ error }}</span>
        <button class="icon-button" type="button" aria-label="关闭提示" @click="error = ''"><X :size="15" /></button>
      </div>

      <div v-if="!activeAgent" class="intro">
        <div class="orbit-illustration" aria-hidden="true">
          <i></i><i></i><i></i><span><Orbit :size="50" :stroke-width="1.35" /></span>
        </div>
        <h2>创建你的第一个 Agent</h2>
        <p>每个 Agent 都有自己的私聊。</p>
        <button type="button" class="primary" @click="newAgent"><Plus :size="17" />新建 Agent<ArrowRight :size="16" /></button>
        <button type="button" class="import-link" @click="navigate('compute')">导入已有 Agent</button>
      </div>

      <div v-else class="chat-body" :class="{ 'with-execution': isDetailsExpanded }">
        <section class="conversation" aria-label="聊天记录">
          <div ref="scrollArea" class="message-scroll" @scroll.passive="updateScroll">
            <div v-if="!turns.length && connecting" class="chat-empty" role="status"><span class="pulse"></span>{{ agentStatus === 'reconnecting' ? '正在重连' : '正在打开私聊' }}</div>
            <div v-else-if="!turns.length" class="chat-empty">
              <span class="chat-empty-icon"><MessageSquare :size="23" /></span>
              <h2>{{ watchOnly ? '此 Session 暂无消息' : `给 ${activeAgent.name} 发条消息` }}</h2>
              <p v-if="ready && !watchOnly">任务会在选定的远程目录中执行。</p>
              <p v-else-if="!ready">{{ activeServer ? '连接后即可开始私聊。' : '选择一台 Compute 来运行此 Agent。' }}</p>
              <button v-if="!ready" type="button" class="primary" @click="connectAgent">{{ activeServer ? '连接 Agent' : '配置 Compute' }}<ArrowRight :size="16" /></button>
            </div>
            <div v-else class="message-list">
              <div v-if="timeline.before" class="history-control">
                <button type="button" class="secondary compact" :disabled="!ready || historyLoading" @click="loadHistory">
                  {{ historyLoading ? '正在加载…' : '加载更早消息' }}
                </button>
                <p v-if="historyError" class="form-error" role="status">{{ historyError }}</p>
              </div>
              <section v-for="turn in turns" :key="turn.id" class="turn">
                <template v-for="message in turn.messages" :key="message.id">
                  <div v-if="firstMessagesOfDay.has(message.id)" class="message-date">{{ firstMessagesOfDay.get(message.id) }}</div>
                  <div class="chat-message" :data-message-id="message.id">
                    <span v-if="message.role === 'user'" class="person-avatar" aria-hidden="true">{{ accountInitial }}</span>
                    <span v-else class="agent-avatar" aria-hidden="true"><Bot :size="18" :stroke-width="1.8" /></span>
                    <div class="message-content">
                      <div class="sender"><strong>{{ message.role === 'user' ? username : activeAgent.name }}</strong>
                        <time :datetime="message.createdAt">{{ timeFormat.format(new Date(message.createdAt)) }}</time></div>
                      <MarkdownMessage v-if="message.text" class="chat-text" :text="message.text" />
                      <template v-if="message.role === 'assistant'">
                        <RunTools v-if="turn.tools.length && turn.messages.find(({ role }) => role === 'assistant')?.id === message.id"
                          :tools="turn.tools" :compute="activeServer?.name" />
                        <div v-if="turn.state === 'running'" class="running"><span class="pulse"></span>{{ message.text ? '正在回复' : '正在远端执行' }}</div>
                        <p v-else-if="turn.error || turn.state === 'interrupted'" class="turn-error">{{ turn.error || '回合已停止。' }}</p>
                        <p v-else-if="!message.text && !turn.tools.length" class="running">回合已完成。</p>
                      </template>
                    </div>
                  </div>
                </template>
                <div v-if="turn.external && !turn.messages.some(({ role }) => role === 'assistant')" class="external-progress">
                  <RunTools v-if="turn.tools.length" :tools="turn.tools" :compute="activeServer?.name" />
                  <p v-if="turn.error" class="turn-error">{{ turn.error }}</p>
                  <div v-else-if="turn.state === 'running'" class="running"><span class="pulse"></span>正在运行</div>
                </div>
              </section>
            </div>
          </div>

          <div v-if="ready || turns.length" class="composer-area">
            <button v-if="!pinnedToBottom" class="icon-button latest" type="button" aria-label="跳到最新消息" @click="scrollLatest('smooth')"><ArrowDown :size="18" /></button>
            <div v-if="!ready" class="offline-composer">
              <span>{{ connecting ? '正在连接 Agent…' : 'Agent 未连接' }}</span>
              <button v-if="!connecting" type="button" class="secondary" @click="connectAgent">连接 Agent</button>
            </div>
            <div v-else-if="watchOnly || externalRunning" class="offline-composer">
              <span>{{ activeSession?.canContinue === false ? '此 Session 的工作目录不在 Host 工作根目录内，可以查看历史。' : externalRunning ? 'Codex 正在执行当前回合' : '正在监看 Codex Session' }}</span>
              <button v-if="watchOnly && activeSession?.canContinue !== false" type="button" class="secondary" :disabled="externalRunning" @click="orbit.continueSession">继续对话</button>
            </div>
            <form v-else class="composer" @submit.prevent="send">
              <textarea v-model="draft" aria-label="消息" :placeholder="'发消息给 ' + activeAgent.name + '…'"
                :disabled="retrying" rows="2" maxlength="32000" @keydown="composerKey"></textarea>
              <div class="composer-controls">
                <span v-if="retrying">此消息待确认，可重新发送</span>
                <span v-else class="composer-harness"><Terminal :size="14" />Codex CLI</span>
                <button v-if="(activeSession?.attached || activeSession?.source === 'codex') && !currentRun && !retrying" type="button" class="secondary compact" @click="orbit.watchSession">监看</button>
                <button v-if="currentRun && !retrying" class="send stop" type="button" aria-label="停止当前回合" title="停止当前回合" @click="stop"><Square :size="11" fill="currentColor" />停止回合</button>
                <button v-else class="send" type="submit" :aria-label="retrying ? '重新发送' : '发送消息'" :title="retrying ? '重新发送' : '发送消息'" :disabled="!canSend"><ArrowUp :size="15" />{{ retrying ? '重试' : '发送' }}</button>
              </div>
            </form>
            <p v-if="ready && !watchOnly && !externalRunning" class="composer-keyboard">Enter 发送 · Shift + Enter 换行</p>
          </div>
        </section>
        <aside v-if="isDetailsExpanded" class="execution-pane" aria-labelledby="execution-title">
          <div class="execution-heading"><h2 id="execution-title">执行详情</h2><Terminal :size="17" /></div>
          <div class="execution-status">
            <span :class="{ 'is-running': isRunning }">{{ executionStatus }}</span>
            <p v-if="isRunning && activeServer">当前回合在 {{ activeServer.name }} 上运行。</p>
            <p v-else-if="latestRun?.error">{{ latestRun.error }}</p>
          </div>
          <h2>执行环境</h2>
          <dl class="execution-environment">
            <div><dt>Compute</dt><dd>{{ activeServer?.name || '待配置' }}</dd></div>
            <div><dt>工作目录</dt><dd><code>{{ currentWorkspace || '待连接' }}</code></dd></div>
            <div><dt>执行权限</dt><dd>{{ executionPermission }}</dd></div>
            <div><dt>Harness</dt><dd>Codex CLI</dd></div>
          </dl>
          <h2>执行记录</h2>
          <RunTools v-if="timeline.tools.length" :tools="timeline.tools" plain />
          <p v-else class="form-hint">暂无执行记录</p>
        </aside>
      </div>
    </main>

    <main v-else-if="page === 'settings'" class="management" aria-label="账户设置">
      <header class="workspace-header management-header">
        <div class="management-title"><h1>账户</h1></div>
      </header>
      <div class="management-scroll">
        <section class="directory-card account-card-settings" aria-label="本机账户">
          <div class="directory-card-head">
            <span class="person-avatar" aria-hidden="true">{{ accountInitial }}</span>
            <div class="directory-identity"><h2>{{ username }}</h2><span class="directory-meta">本机账户</span></div>
          </div>
          <div class="directory-card-foot">
            <button class="secondary danger-action" type="button" @click="emit('signOut')"><LogOut :size="17" />退出登录</button>
          </div>
        </section>
      </div>
    </main>

    <main v-else class="management" :aria-label="page === 'agents' ? 'Agent 管理' : 'Compute 管理'">
      <header class="workspace-header management-header">
        <div class="management-title">
          <h1>{{ page === 'agents' ? 'Agents' : 'Compute' }}</h1>
          <span class="management-count">{{ page === 'agents' ? agents.length + ' 个 Agent' : servers.length + ' 台机器' }}</span>
        </div>
        <button v-if="page === 'agents'" type="button" class="primary" @click="newAgent"><Plus :size="17" />新建 Agent</button>
        <button v-else type="button" class="primary" @click="editServer()"><Plus :size="17" />添加 Compute</button>
      </header>

      <div v-if="error && !dialog?.open" class="banner" role="status">
        <CircleAlert :size="17" /><span>{{ error }}</span>
        <button class="icon-button" type="button" aria-label="关闭提示" @click="error = ''"><X :size="15" /></button>
      </div>

      <div class="management-scroll">
        <template v-if="page === 'agents'">
          <label v-if="agents.length" class="search-field">
            <Search :size="17" /><input v-model="agentSearch" type="search" aria-label="搜索 Agent" placeholder="搜索 Agent" />
          </label>
          <div v-if="!agents.length" class="management-empty">
            <span class="directory-icon"><Bot :size="27" :stroke-width="1.65" /></span>
            <h2>还没有 Agent</h2>
            <p>创建后，Agent 会出现在聊天页的私聊列表。</p>
          </div>
          <p v-else-if="!visibleAgents.length" class="no-results" role="status">找不到匹配的 Agent。</p>
          <ul v-else class="directory-list" aria-label="全部 Agents">
            <li v-for="item in visibleAgents" :key="item.id" class="directory-card">
              <div class="directory-card-head">
                <span class="directory-icon"><Bot :size="23" :stroke-width="1.7" /></span>
                <div class="directory-identity">
                  <h2 :title="item.name">{{ item.name }}</h2>
                  <span class="directory-meta">Codex CLI</span>
                </div>
                <button type="button" class="icon-button" :aria-label="'编辑 ' + item.name" title="Agent 设置" @click="editAgent(item.id)"><Settings2 :size="17" /></button>
              </div>
              <p v-if="item.instructions" class="agent-description">{{ item.instructions }}</p>
              <div class="directory-card-foot">
                <span class="directory-meta compute-meta" :title="computeName(item.serverId)"><Monitor :size="15" />{{ computeName(item.serverId) || '待配置 Compute' }}</span>
                <button type="button" class="secondary compact" :aria-label="'打开 ' + item.name + ' 的私聊'" @click="select(item.id)"><MessageSquare :size="15" />私聊</button>
              </div>
            </li>
          </ul>
        </template>

        <template v-else>
          <label v-if="servers.length" class="search-field">
            <Search :size="17" /><input v-model="computeSearch" type="search" aria-label="搜索 Compute" placeholder="搜索 Compute 名称或地址" />
          </label>
          <div v-if="!servers.length" class="management-empty">
            <span class="directory-icon compute-icon"><Monitor :size="27" :stroke-width="1.65" /></span>
            <h2>还没有 Compute</h2>
            <p>使用地址和密码连接已运行 Orbit Host 的机器。</p>
          </div>
          <p v-else-if="!visibleServers.length" class="no-results" role="status">找不到匹配的 Compute。</p>
          <ul v-else class="directory-list" aria-label="全部 Compute">
            <li v-for="item in visibleServers" :key="item.id" class="directory-card">
              <div class="directory-card-head">
                <span class="directory-icon compute-icon"><Monitor :size="23" :stroke-width="1.7" /></span>
                <div class="directory-identity">
                  <h2 :title="item.name">{{ item.name }}</h2>
                  <span class="directory-meta endpoint" :title="serverAddress(item)">{{ serverAddress(item) }}</span>
                </div>
                <button type="button" class="icon-button" :aria-label="'编辑 ' + item.name" title="编辑 Compute" @click="editServer(item)"><Settings2 :size="17" /></button>
              </div>
              <div class="compute-details">
                <span class="connection-label"><i :class="computeStatus(item.id)"></i>{{ {
                  offline: '未连接', connecting: '正在连接', online: '已连接', reconnecting: '正在重连',
                }[computeStatus(item.id)] }}</span>
                <span class="directory-meta">{{ agents.filter((agent) => agent.serverId === item.id).length }} 个 Agent</span>
              </div>
              <p v-if="computeErrors.has(item.id)" class="form-error" role="status">{{ computeErrors.get(item.id) }}</p>
              <div class="directory-card-foot compute-actions">
                <button v-if="computeStatus(item.id) !== 'offline'" type="button" class="secondary compact" @click="orbit.disconnect(item.id)">断开</button>
                <button v-else type="button" class="secondary compact" :aria-label="'连接 ' + item.name" @click="useCompute(item, 'connect')">连接</button>
                <button type="button" class="secondary compact" :aria-label="'修改 ' + item.name + ' 的密码'" :disabled="computeStatus(item.id) !== 'online'" @click="editPassword(item)">修改密码</button>
                <button type="button" class="secondary compact" :aria-label="'从 ' + item.name + ' 导入 Agent'" :disabled="computeStatus(item.id) === 'connecting'" @click="useCompute(item, 'import')"><Download :size="15" />导入 Agent</button>
              </div>
            </li>
          </ul>
        </template>
      </div>
    </main>

    <dialog ref="dialog" :class="{ 'agent-dialog': panel === 'agent' }" aria-labelledby="dialog-title" @cancel.prevent="closeDialog">
      <div class="dialog-header">
        <div class="dialog-icon"><component :is="panel === 'agent' || panel === 'remove-agent' ? Bot : Monitor" :size="23" /></div>
        <div><h2 id="dialog-title">{{ title }}</h2></div>
        <button type="button" class="icon-button" aria-label="关闭" :disabled="saving" @click="closeDialog"><X :size="19" /></button>
      </div>

      <form v-if="panel === 'agent'" class="form" @submit.prevent="saveAgent">
        <div class="server-picker">
          <label><span id="agent-compute-label">Compute</span><select v-model="agent.serverId" aria-labelledby="agent-compute-label" @change="agent.cwd = ''">
            <option :value="null">稍后选择</option>
            <option v-for="item in servers" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select></label>
          <button type="button" class="secondary" @click="editServer(undefined, 'agent')"><Plus :size="15" />添加</button>
        </div>
        <p v-if="switchingServer" class="form-hint">切回原 Compute 即可继续之前的私聊。</p>
        <label>Agent 名称<input v-model="agent.name" data-initial-focus placeholder="例如 项目助手" required maxlength="80" /></label>
        <label><span><span id="agent-role-label">角色说明</span> <small id="agent-role-hint">可选，作为 Agent 的指令</small></span><textarea v-model="agent.instructions" aria-labelledby="agent-role-label" aria-describedby="agent-role-hint" rows="3" maxlength="8000" placeholder="角色、职责或工作要求"></textarea></label>
        <label><span id="agent-harness-label">Harness 后端</span><select v-model="agent.backend" aria-labelledby="agent-harness-label"><option value="codex">Codex CLI</option></select></label>
        <details class="advanced-settings" :open="agentHasAdvanced">
          <summary>高级设置</summary>
          <div class="advanced-fields">
            <label>远程工作目录<input v-model="agent.cwd" :placeholder="(agent.serverId && workspaceRoots.get(agent.serverId)) || '使用 Compute 的工作根目录'" spellcheck="false" maxlength="2048" /></label>
            <label><span id="agent-mode-label">执行权限</span><select v-model="agent.mode" aria-labelledby="agent-mode-label"><option value="read-only">只读</option><option value="workspace-write">可写入工作目录</option></select></label>
          </div>
        </details>
        <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p>
        <div class="dialog-actions">
          <button v-if="agentId" type="button" class="secondary danger-action" @click="openPanel('remove-agent')">删除 Agent</button>
          <button type="button" class="secondary" @click="closeDialog">取消</button>
          <button class="primary" type="submit">{{ agentId ? '保存设置' : '创建 Agent' }}<ChevronRight :size="17" /></button>
        </div>
      </form>

      <form v-else-if="panel === 'remove-agent'" class="form" @submit.prevent="removeAgent">
        <p class="form-hint">删除「{{ agents.find(({ id }) => id === agentId)?.name }}」及其私聊入口。已有的 Codex Session 仍可通过 Session 列表查找。</p>
        <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p>
        <div class="dialog-actions">
          <button type="button" class="secondary" data-initial-focus :disabled="saving" @click="openPanel('agent')">返回</button>
          <button class="primary" type="submit" :disabled="saving">{{ saving ? '正在删除…' : '确认删除' }}</button>
        </div>
      </form>

      <div v-else-if="panel === 'sessions'" class="form">
        <ul class="session-choices" aria-label="Channel 的 Session">
          <li v-for="item in sessions" :key="item.id">
            <button type="button" class="secondary session-choice" :aria-current="activeSession?.id === item.id ? 'true' : undefined"
              :disabled="saving" @click="selectSession({ id: item.id })">
              <span>{{ item.title }}</span><Check v-if="activeSession?.id === item.id" :size="16" />
            </button>
          </li>
        </ul>
        <form class="session-create" @submit.prevent="selectSession({ title: sessionTitle.trim() || 'Session ' + (sessions.length + 1) })">
          <input v-model="sessionTitle" aria-label="新 Session 名称" placeholder="Session 名称（可选）" maxlength="100" />
          <button type="submit" class="secondary" :disabled="saving">新建 Session</button>
        </form>
        <div class="session-discovery">
          <button v-if="!searchedSessions || sessionCursor" type="button" class="secondary" :disabled="discovering || saving" @click="searchSessions">
            {{ discovering ? '正在查找…' : searchedSessions ? '加载更多 Codex Session' : '查找已有 Codex Session' }}
          </button>
          <p v-if="searchedSessions && !foundSessions.length && !sessionCursor" class="form-hint">没有找到可显示的 Codex Session。</p>
          <ul v-if="foundSessions.length" class="session-choices" aria-label="已有 Codex Session">
            <li v-for="item in foundSessions" :key="item.threadId">
              <button type="button" class="secondary session-choice" :disabled="saving" @click="selectSession({ threadId: item.threadId })">
                <span>{{ item.title }}</span><small :title="item.cwd">{{ item.canContinue === false ? '只读 · ' : '' }}{{ item.cwd }}</small>
              </button>
            </li>
          </ul>
        </div>
        <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p>
      </div>

      <form v-else-if="panel === 'server'" class="form" @submit.prevent="saveServer">
        <label>服务器地址<input v-model="server.address" data-initial-focus placeholder="127.0.0.1:8787" required spellcheck="false" maxlength="2048" /></label>
        <label v-if="needsServerPassword">服务器密码<input v-model="password" type="password" autocomplete="current-password" required minlength="4" maxlength="256" /></label>
        <label>Compute 名称 <small>可选</small><input v-model="server.name" placeholder="例如 开发服务器" maxlength="80" /></label>
        <p v-if="serverId && needsServerPassword" class="form-hint">保存后，绑定的 Agent 将连接到新地址。</p>
        <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p>
        <div class="dialog-actions">
          <button v-if="serverId" type="button" class="secondary danger-action" :disabled="saving" @click="openPanel('remove-server')">删除 Compute</button>
          <button v-if="serverBack === 'agent'" type="button" class="secondary" :disabled="saving" @click="openPanel('agent')"><ChevronLeft :size="16" />返回</button>
          <button v-else type="button" class="secondary" :disabled="saving" @click="closeDialog">取消</button>
          <button class="primary" type="submit" :disabled="saving">{{ saving ? '正在连接…' : serverId ? '保存 Compute' : '连接' }}<ChevronRight :size="17" /></button>
        </div>
      </form>

      <form v-else-if="panel === 'remove-server'" class="form" @submit.prevent="removeServer">
        <p class="form-hint">删除「{{ editingServer?.name }}」的本机连接配置。关联 Agent 可以重新选择 Compute，服务器上的会话可在重新连接后导入。</p>
        <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p>
        <div class="dialog-actions">
          <button type="button" class="secondary" data-initial-focus :disabled="saving" @click="openPanel('server')">返回</button>
          <button class="primary" type="submit" :disabled="saving">{{ saving ? '正在删除…' : '确认删除' }}</button>
        </div>
      </form>

      <form v-else-if="panel === 'password'" class="form" @submit.prevent="changePassword">
        <p v-if="accessTarget" class="form-hint"><strong>{{ accessTarget.name }}</strong> · {{ serverAddress(accessTarget) }}</p>
        <label>新密码<input v-model="password" data-initial-focus type="password" autocomplete="new-password" required :minlength="minimumPasswordLength" maxlength="256" /></label>
        <label>确认新密码<input v-model="confirmPassword" type="password" autocomplete="new-password" required :minlength="minimumPasswordLength" maxlength="256" /></label>
        <p class="form-hint">其他客户端需要使用新密码重新连接。</p>
        <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p>
        <div class="dialog-actions">
          <button type="button" class="secondary" :disabled="saving" @click="closeDialog">取消</button>
          <button class="primary" type="submit" :disabled="saving">{{ saving ? '正在修改…' : '修改密码' }}</button>
        </div>
      </form>

      <form v-else class="form" @submit.prevent="connect">
        <p v-if="accessTarget" class="form-hint"><strong>{{ accessTarget.name }}</strong> · {{ serverAddress(accessTarget) }}</p>
        <label>服务器密码<input v-model="password" data-initial-focus type="password" autocomplete="current-password" required minlength="4" maxlength="256" /></label>
        <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p>
        <div class="dialog-actions">
          <button type="button" class="secondary" :disabled="saving" @click="closeDialog">取消</button>
          <button class="primary" type="submit" :disabled="saving">{{ saving ? '正在连接…' : '连接' }}<ChevronRight :size="17" /></button>
        </div>
      </form>
    </dialog>
  </div>
</template>
