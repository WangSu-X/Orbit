<script setup lang="ts">
import { LogOut } from 'lucide-vue-next';
import { computed } from 'vue';

const props = defineProps<{ username: string }>();
const emit = defineEmits<{ signOut: [] }>();
const accountInitial = computed(() => Array.from(props.username)[0]?.toUpperCase() || 'O');
</script>

<template>
  <main class="management" aria-label="账户设置">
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
</template>
