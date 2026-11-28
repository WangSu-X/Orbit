<script setup lang="ts">
import { Bot, Check, ChevronLeft, ChevronRight, Monitor, Plus, X } from 'lucide-vue-next';
import { isTauri } from '@tauri-apps/api/core';
import { computed, nextTick, reactive, ref } from 'vue';

import type { CodexSession } from '@orbit/host/protocol';

import { normalizeFingerprint, normalizeServerAddress, serverAddress } from '../api/address';
import { agentAvatar, randomAvatar } from '../assets/avatars';
import { emptyAgent, emptyServer } from '../store/catalog';
import type { ServerProfile } from '../store/catalog';
import type { OrbitStore } from '../store/orbit';
import { messageFor } from '../utils/errors';
import AgentAvatar from './AgentAvatar.vue';
import AvatarPicker from './AvatarPicker.vue';

const { orbit } = defineProps<{ orbit: OrbitStore }>();
const emit = defineEmits<{
  agentCreated: []; computeCreated: []; imported: []; sessionChanged: []; openChange: [isOpen: boolean];
}>();
const { agents, servers, workspaceRoots, passwordMinimums, activeSession, ready, sessions } = orbit;
type Panel = 'agent' | 'avatar' | 'remove-agent' | 'server' | 'remove-server' | 'access' | 'password' | 'sessions';
type AccessMode = 'chat' | 'connect' | 'import';
const dialog = ref<HTMLDialogElement>();
const panel = ref<Panel>('agent');
const dialogError = ref('');
const saving = ref(false);
const agent = reactive({ ...emptyAgent });
const avatarTargetId = ref<string>();
const pickerAvatar = ref('');
const server = reactive({ ...emptyServer });
const canUseFingerprint = isTauri();
const fingerprint = ref('');
const agentId = ref<string>();
const agentHasAdvanced = ref(false);
const serverId = ref<string>();
const editingServer = computed(() => servers.value.find(({ id }) => id === serverId.value));
const needsServerPassword = computed(() => {
  try {
    const address = normalizeServerAddress(server.address);
    return address !== editingServer.value?.address
      || normalizeFingerprint(fingerprint.value, address) !== editingServer.value?.fingerprint;
  }
  catch { return true; }
});
const previouslyConfiguredServer = ref<string | null>(null);
const serverBack = ref<'agent' | 'compute'>('compute');
const accessMode = ref<AccessMode>('chat');
const accessTarget = ref<ServerProfile>();
const password = ref('');
const confirmPassword = ref('');
const minimumPasswordLength = computed(() => (accessTarget.value && passwordMinimums.get(accessTarget.value.id)) || 4);
const foundSessions = ref<CodexSession[]>([]);
const sessionCursor = ref<string | null>(null);
const discovering = ref(false);
const searchedSessions = ref(false);
const sessionTitle = ref('');
const switchingServer = computed(() => Boolean(agentId.value && previouslyConfiguredServer.value && previouslyConfiguredServer.value !== agent.serverId));
const title = computed(() => {
  if (panel.value === 'agent') return agentId.value ? 'Agent 设置' : '新建 Agent';
  if (panel.value === 'avatar') return '更换头像';
  if (panel.value === 'remove-agent') return '删除 Agent';
  if (panel.value === 'server') return serverId.value ? '编辑 Compute' : '添加 Compute';
  if (panel.value === 'remove-server') return '删除 Compute';
  if (panel.value === 'password') return '修改服务器密码';
  if (panel.value === 'sessions') return '选择 Session';
  return accessMode.value === 'import' ? '导入 Agent' : '连接 Compute';
});

function openPanel(next: Panel) {
  panel.value = next;
  dialogError.value = '';
  void nextTick(() => {
    if (!dialog.value || panel.value !== next) return;
    if (!dialog.value.open) {
      dialog.value.showModal();
      emit('openChange', true);
    }
    dialog.value.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
  });
}

function editAgent(id?: string) {
  const item = agents.value.find((candidate) => candidate.id === id);
  agentId.value = item?.id;
  agentHasAdvanced.value = Boolean(item && (item.cwd || item.mode !== 'read-only'));
  previouslyConfiguredServer.value = item?.serverId ?? null;
  Object.assign(agent, item ? {
    name: item.name, backend: item.backend, serverId: item.serverId, cwd: item.cwd,
    instructions: item.instructions, mode: item.mode, avatar: agentAvatar(item),
  } : { ...emptyAgent, avatar: randomAvatar(agents.value.map(agentAvatar)) });
  openPanel('agent');
}

function editAvatar(id?: string) {
  const item = id ? agents.value.find((candidate) => candidate.id === id) : undefined;
  avatarTargetId.value = item?.id;
  pickerAvatar.value = item ? agentAvatar(item) : (agent.avatar || randomAvatar([]));
  openPanel('avatar');
}

function finishAvatar(avatar?: string) {
  if (avatarTargetId.value) {
    const item = agents.value.find(({ id }) => id === avatarTargetId.value);
    if (item && avatar) item.avatar = avatar;
    closeDialog();
  } else {
    if (avatar) agent.avatar = avatar;
    openPanel('agent');
  }
}

function dismissDialog() {
  if (panel.value === 'avatar') finishAvatar();
  else closeDialog();
}

function editServer(item?: ServerProfile, back: 'agent' | 'compute' = 'compute') {
  serverId.value = item?.id;
  serverBack.value = back;
  Object.assign(server, item ? { name: item.name, address: serverAddress(item) } : emptyServer);
  fingerprint.value = item?.fingerprint || '';
  password.value = '';
  openPanel('server');
}

function closeDialog() {
  if (!saving.value) {
    password.value = '';
    confirmPassword.value = '';
    hideDialog();
  }
}

function saveAgent() {
  try {
    orbit.saveAgent({ ...agent }, agentId.value);
    if (!agentId.value) emit('agentCreated');
    closeDialog();
  } catch (cause) { dialogError.value = messageFor(cause); }
}

async function removeAgent() {
  if (!agentId.value || saving.value) return;
  saving.value = true;
  dialogError.value = '';
  try {
    await orbit.removeAgent(agentId.value);
    hideDialog();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

async function saveServer() {
  saving.value = true;
  dialogError.value = '';
  try {
    const id = await orbit.saveServer({ ...server, fingerprint: fingerprint.value }, password.value, serverId.value);
    if (!serverId.value) emit('computeCreated');
    password.value = '';
    if (serverBack.value === 'agent' && id !== agent.serverId) {
      agent.serverId = id;
      agent.cwd = '';
    }
    if (serverBack.value === 'agent') openPanel('agent');
    else hideDialog();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

async function removeServer() {
  if (!serverId.value || saving.value) return;
  saving.value = true;
  dialogError.value = '';
  try {
    await orbit.removeServer(serverId.value);
    hideDialog();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

function access(item: ServerProfile, mode: AccessMode = 'chat') {
  accessTarget.value = item;
  accessMode.value = mode;
  fingerprint.value = item.fingerprint || '';
  password.value = '';
  openPanel('access');
}

async function connect() {
  if (!accessTarget.value) return;
  saving.value = true;
  dialogError.value = '';
  try {
    const pin = normalizeFingerprint(fingerprint.value, accessTarget.value.address);
    await orbit.authorize(accessTarget.value, password.value, pin);
    if (accessMode.value === 'import') {
      await orbit.importFrom(accessTarget.value);
      emit('imported');
    }
    password.value = '';
    hideDialog();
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
    hideDialog();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

function openSessions() {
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
    if (ready.value && activeSession.value?.id !== previousSessionId) emit('sessionChanged');
    hideDialog();
  } catch (cause) { dialogError.value = messageFor(cause); }
  finally { saving.value = false; }
}

function hideDialog() {
  dialog.value?.close();
  emit('openChange', false);
}

defineExpose({ editAgent, editAvatar, editServer, editPassword, access, openSessions });
</script>

<template>
  <dialog ref="dialog" :class="{ 'agent-dialog': panel === 'agent', 'avatar-dialog': panel === 'avatar' }"
    aria-labelledby="dialog-title" @cancel.prevent="dismissDialog">
    <div class="dialog-header">
      <div v-if="panel !== 'avatar'" class="dialog-icon"><component :is="panel === 'agent' || panel === 'remove-agent' ? Bot : Monitor" :size="23" /></div>
      <div><h2 id="dialog-title">{{ title }}</h2></div>
      <button type="button" class="icon-button" aria-label="关闭" :disabled="saving" @click="dismissDialog"><X :size="19" /></button>
    </div>

    <AvatarPicker v-if="panel === 'avatar'" :avatar="pickerAvatar" @save="finishAvatar" @cancel="finishAvatar()" />

    <form v-else-if="panel === 'agent'" class="form" @submit.prevent="saveAgent">
      <div class="avatar-field">
        <span v-if="agent.avatar" class="agent-avatar"><AgentAvatar :avatar="agent.avatar" /></span>
        <button type="button" class="secondary compact" @click="editAvatar()">更换头像</button>
      </div>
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
      <label v-if="canUseFingerprint">证书指纹 <small>局域网 Host 可从启动终端复制</small><input v-model="fingerprint" placeholder="SHA-256 指纹" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="128" /></label>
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
      <label v-if="canUseFingerprint">证书指纹 <small>局域网 Host 可从启动终端复制</small><input v-model="fingerprint" placeholder="SHA-256 指纹" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="128" /></label>
      <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p>
      <div class="dialog-actions">
        <button type="button" class="secondary" :disabled="saving" @click="closeDialog">取消</button>
        <button class="primary" type="submit" :disabled="saving">{{ saving ? '正在连接…' : '连接' }}<ChevronRight :size="17" /></button>
      </div>
    </form>
  </dialog>
</template>
