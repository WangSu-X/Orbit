<script setup lang="ts">
import { Check, CircleAlert, LoaderCircle, MessageSquare, Plus, Square } from 'lucide-vue-next';
import { computed } from 'vue';

import { agentAvatar } from '../assets/avatars';
import AgentAvatar from '../components/AgentAvatar.vue';
import type { OrbitStore } from '../store/orbit';

const props = defineProps<{ orbit: OrbitStore }>();
const emit = defineEmits<{ open: [id: string]; newAgent: [] }>();
const { agents, agentRunState, computeName } = props.orbit;
const rows = computed(() => agents.value.map((agent) => ({
  agent,
  preview: agent.serverId ? agent.chats[agent.serverId]?.preview : undefined,
  state: agentRunState(agent),
})).sort((a, b) => (b.preview?.createdAt ?? b.agent.createdAt).localeCompare(a.preview?.createdAt ?? a.agent.createdAt)));
const statuses = {
  running: { icon: LoaderCircle, label: '运行中' },
  completed: { icon: Check, label: '已完成' },
  failed: { icon: CircleAlert, label: '运行失败' },
  interrupted: { icon: Square, label: '已停止' },
};
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

function previewDate(createdAt: string) {
  const date = new Date(createdAt);
  return (date.toDateString() === new Date().toDateString() ? timeFormat : dateFormat).format(date);
}
</script>

<template>
  <main class="mobile-conversations" aria-label="对话列表">
    <header class="mobile-chat-bar">
      <h1>对话</h1>
      <button type="button" class="icon-button" aria-label="新建 Agent" title="新建 Agent" @click="emit('newAgent')"><Plus :size="23" /></button>
    </header>
    <ul v-if="rows.length" class="mobile-conversation-rows">
      <li v-for="{ agent, preview, state } in rows" :key="agent.id">
        <button type="button" class="mobile-conversation-row" @click="emit('open', agent.id)">
          <span class="agent-avatar"><AgentAvatar :avatar="agentAvatar(agent)" /></span>
          <span class="mobile-conversation-copy">
            <strong>{{ agent.name }}</strong>
            <span class="mobile-conversation-preview">{{ preview?.text || computeName(agent.serverId) || '待配置 Compute' }}</span>
          </span>
          <span class="mobile-conversation-meta">
            <time v-if="preview" :datetime="preview.createdAt">{{ previewDate(preview.createdAt) }}</time>
            <span v-if="state" class="agent-run-status" :class="state" :aria-label="statuses[state].label" :title="statuses[state].label">
              <component :is="statuses[state].icon" :size="15" aria-hidden="true" />
            </span>
          </span>
        </button>
      </li>
    </ul>
    <div v-else class="mobile-conversation-empty">
      <MessageSquare :size="28" />
      <p>还没有对话</p>
      <button type="button" class="secondary" @click="emit('newAgent')">新建 Agent</button>
    </div>
  </main>
</template>
