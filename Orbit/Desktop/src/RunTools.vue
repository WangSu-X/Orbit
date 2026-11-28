<script setup lang="ts">
import { Check, CircleAlert, Clock, Terminal } from 'lucide-vue-next';

import type { Tool } from '@orbit/host/protocol';

defineProps<{ tools: Tool[]; compute?: string; plain?: boolean }>();

const statuses = {
  running: { label: '执行中', icon: Clock },
  completed: { label: '已完成', icon: Check },
  failed: { label: '执行失败', icon: CircleAlert },
};
</script>

<template>
  <div class="run-tools" :class="{ 'run-tools--plain': plain }">
    <div v-if="!plain" class="run-tools-heading">
      <Terminal :size="15" /><strong>远端命令</strong><span v-if="compute">{{ compute }}</span>
    </div>
    <ul>
      <li v-for="tool in tools" :key="tool.id">
        <code>{{ tool.label }}</code>
        <span class="tool-status" :class="tool.state">
          <component :is="statuses[tool.state].icon" :size="13" />{{ statuses[tool.state].label }}
        </span>
      </li>
    </ul>
  </div>
</template>
