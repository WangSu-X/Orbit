<script setup lang="ts">
import { ref } from 'vue';

import { useNavigation } from '../router/navigation';
import type { Page } from '../router/navigation';
import type { ServerProfile } from '../store/catalog';
import { useOrbit } from '../store/orbit';
import { messageFor } from '../utils/errors';
import AgentsView from '../views/AgentsView.vue';
import ChatView from '../views/ChatView.vue';
import ComputeView from '../views/ComputeView.vue';
import SettingsView from '../views/SettingsView.vue';
import OrbitDialogs from './OrbitDialogs.vue';
import OrbitNavigation from './OrbitNavigation.vue';

const props = defineProps<{ accountId: string; username: string }>();
const emit = defineEmits<{ signOut: [] }>();
const orbit = useOrbit(props.accountId);
const { activeAgent, activeServer, agentStatus, computeStatus, error } = orbit;
const { page, navigate: setPage } = useNavigation();
const chatView = ref<InstanceType<typeof ChatView>>();
const dialogs = ref<InstanceType<typeof OrbitDialogs>>();
const isDialogOpen = ref(false);
const isSidebarExpanded = ref(window.matchMedia('(min-width: 641px)').matches);
const agentSearch = ref('');
const computeSearch = ref('');

function navigate(next: Page) {
  if (next === page.value) return;
  if (page.value === 'chats') chatView.value?.leave();
  setPage(next);
}

function newAgent() {
  navigate('agents');
  dialogs.value?.editAgent();
}

async function useCompute(item: ServerProfile, mode: 'connect' | 'import') {
  if (computeStatus(item.id) !== 'online') {
    dialogs.value?.access(item, mode);
    return;
  }
  try {
    await orbit.importFrom(item);
    navigate('chats');
  } catch (cause) { error.value = messageFor(cause); }
}

function connectAgent() {
  if (!activeServer.value) {
    chatView.value?.closeConversationSettings();
    dialogs.value?.editAgent(activeAgent.value?.id);
    return;
  }
  if (agentStatus.value === 'online') void orbit.select(activeAgent.value?.id, true);
  else dialogs.value?.access(activeServer.value);
}

function select(id: string) {
  navigate('chats');
  if (window.matchMedia('(max-width: 640px)').matches) isSidebarExpanded.value = false;
  if (id === activeAgent.value?.id) return;
  chatView.value?.closeConversationSettings();
  void orbit.select(id);
}
</script>

<template>
  <div class="orbit-app" :class="{ 'with-sidebar': isSidebarExpanded && page === 'chats' }">
    <OrbitNavigation v-model:sidebar-expanded="isSidebarExpanded" :page="page" @navigate="navigate" />

    <ChatView ref="chatView" v-model:sidebar-expanded="isSidebarExpanded"
      :is-active="page === 'chats'" :is-dialog-open="isDialogOpen" :orbit="orbit" :username="username"
      @new-agent="newAgent" @edit-agent="dialogs?.editAgent($event)" @edit-avatar="dialogs?.editAvatar($event)"
      @open-compute="navigate('compute')" @connect-agent="connectAgent"
      @open-sessions="dialogs?.openSessions()" @select-agent="select" />
    <AgentsView v-if="page === 'agents'" v-model:search="agentSearch" :orbit="orbit" :is-dialog-open="isDialogOpen"
      @new-agent="newAgent" @edit-agent="dialogs?.editAgent($event)" @edit-avatar="dialogs?.editAvatar($event)"
      @select-agent="select" />
    <ComputeView v-else-if="page === 'compute'" v-model:search="computeSearch" :orbit="orbit" :is-dialog-open="isDialogOpen"
      @edit-compute="dialogs?.editServer($event)" @use-compute="useCompute" @edit-password="dialogs?.editPassword($event)" />
    <SettingsView v-else-if="page === 'settings'" :username="username" @sign-out="emit('signOut')" />

    <OrbitDialogs ref="dialogs" :orbit="orbit" @open-change="isDialogOpen = $event" @agent-created="agentSearch = ''"
      @compute-created="computeSearch = ''" @imported="navigate('chats')" @session-changed="isSidebarExpanded = true" />
  </div>
</template>
