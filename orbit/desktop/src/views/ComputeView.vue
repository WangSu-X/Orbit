<script setup lang="ts">
import { Download, Monitor, Plus, Search, Settings2 } from 'lucide-vue-next';
import { computed } from 'vue';

import { serverAddress } from '../api/address';
import type { ServerProfile } from '../store/catalog';
import ErrorBanner from '../components/ErrorBanner.vue';
import type { OrbitStore } from '../store/orbit';

const props = defineProps<{ orbit: OrbitStore; isDialogOpen: boolean }>();
const search = defineModel<string>('search', { required: true });

const emit = defineEmits<{
  editCompute: [server?: ServerProfile]; editPassword: [server: ServerProfile];
  useCompute: [server: ServerProfile, mode: 'connect' | 'import'];
}>();
const { agents, servers, computeStatus, computeErrors, disconnect, error } = props.orbit;
const visibleServers = computed(() => {
  const query = search.value.trim().toLowerCase();
  return servers.value.filter(({ name, address }) => name.toLowerCase().includes(query) || address.toLowerCase().includes(query));
});
</script>

<template>
  <main class="management" aria-label="Compute 管理">
    <header class="workspace-header management-header">
      <div class="management-title">
        <h1>Compute</h1>
        <span class="management-count">{{ servers.length }} 台机器</span>
      </div>
      <button type="button" class="primary" @click="emit('editCompute')"><Plus :size="17" />添加 Compute</button>
    </header>

    <ErrorBanner v-if="error && !isDialogOpen" :message="error" @dismiss="error = ''" />

    <div class="management-scroll">
      <label v-if="servers.length" class="search-field">
        <Search :size="17" /><input v-model="search" type="search" aria-label="搜索 Compute" placeholder="搜索 Compute 名称或地址" />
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
            <button type="button" class="icon-button" :aria-label="'编辑 ' + item.name" title="编辑 Compute" @click="emit('editCompute', item)"><Settings2 :size="17" /></button>
          </div>
          <div class="compute-details">
            <span class="connection-label"><i :class="computeStatus(item.id)"></i>{{ {
              offline: '未连接', connecting: '正在连接', online: '已连接', reconnecting: '正在重连',
            }[computeStatus(item.id)] }}</span>
            <span class="directory-meta">{{ agents.filter((agent) => agent.serverId === item.id).length }} 个 Agent</span>
          </div>
          <p v-if="computeErrors.has(item.id)" class="form-error" role="status">{{ computeErrors.get(item.id) }}</p>
          <div class="directory-card-foot compute-actions">
            <button v-if="computeStatus(item.id) !== 'offline'" type="button" class="secondary compact" @click="disconnect(item.id)">断开</button>
            <button v-else type="button" class="secondary compact" :aria-label="'连接 ' + item.name" @click="emit('useCompute', item, 'connect')">连接</button>
            <button type="button" class="secondary compact" :aria-label="'修改 ' + item.name + ' 的密码'" :disabled="computeStatus(item.id) !== 'online'" @click="emit('editPassword', item)">修改密码</button>
            <button type="button" class="secondary compact" :aria-label="'从 ' + item.name + ' 导入 Agent'" :disabled="computeStatus(item.id) === 'connecting'" @click="emit('useCompute', item, 'import')"><Download :size="15" />导入 Agent</button>
          </div>
        </li>
      </ul>
    </div>
  </main>
</template>
