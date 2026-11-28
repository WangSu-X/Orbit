<script setup lang="ts">
import {
  ArrowDown, ArrowRight, ArrowUp, Check, ChevronRight, CircleAlert, Clock, LoaderCircle, MessageSquare,
  Orbit, PanelLeftClose, PanelLeftOpen, Plus, Settings, Settings2, Square, X,
} from 'lucide-vue-next';
import { computed, nextTick, reactive, ref, watch } from 'vue';

import { agentAvatar } from '../assets/avatars';
import AgentAvatar from '../components/AgentAvatar.vue';
import ErrorBanner from '../components/ErrorBanner.vue';
import MarkdownMessage from '../components/MarkdownMessage.vue';
import RunTools from '../components/RunTools.vue';
import type { OrbitStore } from '../store/orbit';
import { messageFor } from '../utils/errors';

const props = defineProps<{ orbit: OrbitStore; isActive: boolean; isDialogOpen: boolean; username: string }>();
const emit = defineEmits<{
  newAgent: []; editAgent: [id: string]; editAvatar: [id: string];
  openCompute: []; connectAgent: []; openSessions: []; selectAgent: [id: string];
}>();
const isSidebarExpanded = defineModel<boolean>('sidebarExpanded', { required: true });
const { orbit } = props;
const {
  agents, activeAgent, activeServer, agentStatus, ready, error, timeline, currentRun,
  loading, sending, pending, agentRunState, computeName, sessions,
  activeSession, activeChatKey, historyLoading, externalRunning, watchOnly,
} = orbit;
const conversationSettings = ref<HTMLElement>();
const isConversationSettingsOpen = ref(false);
const isSwitchingSession = ref(false);
const accountInitial = computed(() => Array.from(props.username)[0]?.toUpperCase() || 'O');
const scrollArea = ref<HTMLDivElement>();
const pinnedToBottom = ref(true);
const scrollPositions = new Map<string, { top: number; pinned: boolean }>();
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
const connecting = computed(() => loading.value || agentStatus.value === 'connecting' || agentStatus.value === 'reconnecting');
const isRunning = computed(() => Boolean(currentRun.value) || externalRunning.value);
const sessionStatus = computed(() => isRunning.value ? '执行中' : loading.value ? '正在加载' : '当前 Session');
const runStatuses = {
  running: { label: '运行中', icon: LoaderCircle },
  completed: { label: '已完成', icon: Check },
  failed: { label: '运行失败', icon: CircleAlert },
  interrupted: { label: '已停止', icon: Square },
};
const sidebarAgents = computed(() => agents.value.map((item) => {
  const isReading = props.isActive && activeAgent.value?.id === item.id && timeline.value.messages.length > 0;
  const isRunning = isReading && Boolean(currentRun.value || externalRunning.value);
  return { item, state: isRunning ? 'running' : isReading ? undefined : agentRunState(item) };
}));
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
watch(() => [timeline.value.lastSeq, timeline.value.messages.at(-1)?.id, timeline.value.messages.at(-1)?.text, isSidebarExpanded.value], () => {
  if (pinnedToBottom.value) void nextTick(() => scrollLatest());
});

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

watch(() => props.isActive, (isActive) => {
  if (isActive) restoreScroll(activeChatKey.value);
});

function leave() {
  closeConversationSettings();
  saveScroll(activeChatKey.value);
}

function editAgent(id: string) {
  closeConversationSettings();
  emit('editAgent', id);
}

function openSessions() {
  closeConversationSettings();
  emit('openSessions');
}

defineExpose({ leave, closeConversationSettings });
</script>

<template>
  <aside v-if="isActive" v-show="isSidebarExpanded" id="chat-sidebar" class="sidebar" aria-label="二级导航">
    <h2 class="sidebar-title">对话</h2>
    <section class="conversations" aria-label="Agent 私聊">
      <div class="list-heading">
        <h3>私聊</h3>
        <button type="button" class="icon-button" aria-label="新建 Agent" title="新建 Agent" @click="emit('newAgent')"><Plus :size="14" /></button>
      </div>
      <nav v-if="agents.length" class="agent-list" aria-label="会话列表">
        <button v-for="{ item, state } in sidebarAgents" :key="item.id" type="button" class="agent" :class="{ selected: activeAgent?.id === item.id }"
          :aria-current="activeAgent?.id === item.id ? 'true' : undefined" @click="emit('selectAgent', item.id)">
          <span class="agent-avatar"><AgentAvatar :avatar="agentAvatar(item)" /></span>
          <span class="agent-copy">
            <strong>{{ item.name }}</strong>
            <small>{{ computeName(item.serverId) || '待配置 Compute' }}</small>
          </span>
          <span v-if="state" class="agent-run-status" :class="state" role="status" :title="runStatuses[state].label">
            <component :is="runStatuses[state].icon" :size="15" aria-hidden="true" />
            <span class="sr-only">{{ runStatuses[state].label }}</span>
          </span>
        </button>
      </nav>
      <p v-else class="empty-list">还没有私聊</p>
    </section>
  </aside>
  <button v-if="isActive && isSidebarExpanded" type="button" class="mobile-sidebar-backdrop"
    aria-label="关闭 Agent 列表" @click="isSidebarExpanded = false"></button>

  <main v-if="isActive" class="workspace">
    <header class="workspace-header chat-header" :aria-label="activeAgent ? activeAgent.name + ' 的私聊' : '对话'">
      <template v-if="activeAgent">
        <button type="button" class="icon-button mobile-sidebar-trigger"
          :aria-label="isSidebarExpanded ? '关闭 Agent 列表' : '选择 Agent'"
          :aria-expanded="isSidebarExpanded" aria-controls="chat-sidebar"
          @click="isSidebarExpanded = !isSidebarExpanded">
          <component :is="isSidebarExpanded ? PanelLeftClose : PanelLeftOpen" :size="19" />
        </button>
        <h1 class="header-avatar">
          <span class="sr-only">{{ activeAgent.name }}</span>
          <button type="button" class="avatar-edit-button" :aria-label="'更换 ' + activeAgent.name + ' 的头像'"
            title="更换头像" @click="emit('editAvatar', activeAgent.id)">
            <AgentAvatar :avatar="agentAvatar(activeAgent)" />
          </button>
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
            <button v-if="sessions.length" type="button" class="secondary compact" :disabled="agentStatus !== 'online'" @click="openSessions">管理 Session</button>
            <button type="button" class="icon-button" aria-label="Agent 设置" title="Agent 设置" @click="editAgent(activeAgent.id)"><Settings2 :size="16" /></button>
          </footer>
        </section>
      </template>
      <h1 v-else class="chat-header-title">对话</h1>
    </header>

    <ErrorBanner v-if="error && !isDialogOpen" :message="error" @dismiss="error = ''" />

    <div v-if="!activeAgent" class="intro">
      <div class="orbit-illustration" aria-hidden="true">
        <i></i><i></i><i></i><span><Orbit :size="50" :stroke-width="1.35" /></span>
      </div>
      <h2>创建你的第一个 Agent</h2>
      <p>每个 Agent 都有自己的私聊。</p>
      <button type="button" class="primary" @click="emit('newAgent')"><Plus :size="17" />新建 Agent<ArrowRight :size="16" /></button>
      <button type="button" class="import-link" @click="emit('openCompute')">导入已有 Agent</button>
    </div>

    <div v-else class="chat-body">
      <section class="conversation" aria-label="聊天记录">
        <div ref="scrollArea" class="message-scroll" @scroll.passive="updateScroll">
          <div v-if="!turns.length && connecting" class="chat-empty" role="status"><span class="pulse"></span>{{ agentStatus === 'reconnecting' ? '正在重连' : '正在打开私聊' }}</div>
          <div v-else-if="!turns.length" class="chat-empty">
            <span class="chat-empty-icon"><MessageSquare :size="23" /></span>
            <h2>{{ watchOnly ? '此 Session 暂无消息' : `给 ${activeAgent.name} 发条消息` }}</h2>
            <p v-if="ready && !watchOnly">任务会在选定的远程目录中执行。</p>
            <p v-else-if="!ready">{{ activeServer ? '连接后即可开始私聊。' : '选择一台 Compute 来运行此 Agent。' }}</p>
            <button v-if="!ready" type="button" class="primary" @click="emit('connectAgent')">{{ activeServer ? '连接 Agent' : '配置 Compute' }}<ArrowRight :size="16" /></button>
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
                  <span v-else class="agent-avatar" aria-hidden="true"><AgentAvatar :avatar="agentAvatar(activeAgent)" /></span>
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
            <button v-if="!connecting" type="button" class="secondary" @click="emit('connectAgent')">连接 Agent</button>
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
              <button v-if="(activeSession?.attached || activeSession?.source === 'codex') && !currentRun && !retrying" type="button" class="secondary compact" @click="orbit.watchSession">监看</button>
              <button v-if="currentRun && !retrying" class="send stop" type="button" aria-label="停止当前回合" title="停止当前回合" @click="stop"><Square :size="11" fill="currentColor" />停止回合</button>
              <button v-else class="send" type="submit" :aria-label="retrying ? '重新发送' : '发送消息'" :title="retrying ? '重新发送' : '发送消息'" :disabled="!canSend"><ArrowUp :size="15" />{{ retrying ? '重试' : '发送' }}</button>
            </div>
          </form>
          <p v-if="ready && !watchOnly && !externalRunning" class="composer-keyboard">Enter 发送 · Shift + Enter 换行</p>
        </div>
      </section>
    </div>
  </main>
</template>
