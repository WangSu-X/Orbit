<script setup lang="ts">
import { PanelLeftClose, PanelLeftOpen, Settings } from 'lucide-vue-next';

import { primaryPages } from '../router/navigation';
import type { Page } from '../router/navigation';

defineProps<{ page: Page }>();
const emit = defineEmits<{ navigate: [page: Page] }>();
const isSidebarExpanded = defineModel<boolean>('sidebarExpanded', { required: true });
</script>

<template>
  <nav class="app-nav" aria-label="一级导航">
    <button v-for="item in primaryPages" :key="item.id" type="button" class="nav-item"
      :class="{ 'nav-item--active': page === item.id }" :aria-label="item.label" :title="item.label"
      :aria-current="page === item.id ? 'page' : undefined" @click="emit('navigate', item.id)">
      <component :is="item.icon" :size="19" :stroke-width="1.8" />
      <span class="mobile-tab-label">{{ item.label }}</span>
    </button>
    <div class="rail-actions">
      <button v-if="page === 'chats'" type="button" class="nav-item sidebar-toggle" aria-controls="chat-sidebar"
        :aria-label="isSidebarExpanded ? '收起二级菜单' : '展开二级菜单'"
        :title="isSidebarExpanded ? '收起二级菜单' : '展开二级菜单'" :aria-expanded="isSidebarExpanded"
        @click="isSidebarExpanded = !isSidebarExpanded">
        <component :is="isSidebarExpanded ? PanelLeftClose : PanelLeftOpen" :size="19" />
      </button>
      <button type="button" class="nav-item account-trigger" :class="{ 'nav-item--active': page === 'settings' }"
        aria-label="设置" title="设置" :aria-current="page === 'settings' ? 'page' : undefined" @click="emit('navigate', 'settings')">
        <Settings :size="19" :stroke-width="1.8" />
        <span class="mobile-tab-label">设置</span>
      </button>
    </div>
  </nav>
</template>
