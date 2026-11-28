<script setup lang="ts">
import { CircleAlert, X } from 'lucide-vue-next';

defineProps<{ message: string }>();
const emit = defineEmits<{ dismiss: [] }>();
</script>

<template>
  <div class="banner" role="status">
    <CircleAlert :size="17" /><span>{{ message }}</span>
    <button class="icon-button" type="button" aria-label="关闭提示" @click="emit('dismiss')"><X :size="15" /></button>
  </div>
</template>
