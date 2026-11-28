<script setup lang="ts">
import { Bot, MessageSquare, Monitor, Plus, Search, Settings2 } from 'lucide-vue-next';
import { computed } from 'vue';

import { agentAvatar } from '../assets/avatars';
import AgentAvatar from '../components/AgentAvatar.vue';
import ErrorBanner from '../components/ErrorBanner.vue';
import type { OrbitStore } from '../store/orbit';

const props = defineProps<{ orbit: OrbitStore; isDialogOpen: boolean }>();
const search = defineModel<string>('search', { required: true });

const emit = defineEmits<{ newAgent: []; editAgent: [id: string]; editAvatar: [id: string]; selectAgent: [id: string] }>();
const { agents, computeName, error } = props.orbit;
const visibleAgents = computed(() => {
  const query = search.value.trim().toLowerCase();
  if (!query) return agents.value;
  return agents.value.filter((item) => [item.name, item.instructions, computeName(item.serverId), 'Codex CLI']
    .some((value) => value.toLowerCase().includes(query)));
});
</script>

<template>
  <main class="management" aria-label="Agent 管理">
    <header class="workspace-header management-header">
      <div class="management-title">
        <h1>Agents</h1>
        <span class="management-count">{{ agents.length }} 个 Agent</span>
      </div>
      <button type="button" class="primary" @click="emit('newAgent')"><Plus :size="17" />新建 Agent</button>
    </header>

    <ErrorBanner v-if="error && !isDialogOpen" :message="error" @dismiss="error = ''" />

    <div class="management-scroll">
      <label v-if="agents.length" class="search-field">
        <Search :size="17" /><input v-model="search" type="search" aria-label="搜索 Agent" placeholder="搜索 Agent" />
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
            <button type="button" class="directory-icon avatar-edit-button" :aria-label="'更换 ' + item.name + ' 的头像'"
              title="更换头像" @click="emit('editAvatar', item.id)"><AgentAvatar :avatar="agentAvatar(item)" /></button>
            <div class="directory-identity">
              <h2 :title="item.name">{{ item.name }}</h2>
              <span class="directory-meta">Codex CLI</span>
            </div>
            <button type="button" class="icon-button" :aria-label="'编辑 ' + item.name" title="Agent 设置" @click="emit('editAgent', item.id)"><Settings2 :size="17" /></button>
          </div>
          <p v-if="item.instructions" class="agent-description">{{ item.instructions }}</p>
          <div class="directory-card-foot">
            <span class="directory-meta compute-meta" :title="computeName(item.serverId)"><Monitor :size="15" />{{ computeName(item.serverId) || '待配置 Compute' }}</span>
            <button type="button" class="secondary compact" :aria-label="'打开 ' + item.name + ' 的私聊'" @click="emit('selectAgent', item.id)"><MessageSquare :size="15" />私聊</button>
          </div>
        </li>
      </ul>
    </div>
  </main>
</template>
