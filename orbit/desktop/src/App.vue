<script setup lang="ts">
import { onMounted, ref } from 'vue';

import ErrorBanner from './components/ErrorBanner.vue';
import OrbitWorkspace from './components/OrbitWorkspace.vue';
import { activeAccount, signOut } from './store/accounts';
import type { Account } from './store/accounts';
import { messageFor } from './utils/errors';
import LoginView from './views/LoginView.vue';

const account = ref<Account | null>(null);
const isReady = ref(false);
const isSigningOut = ref(false);
const accountError = ref('');
const lastUsername = ref('');

onMounted(async () => {
  try {
    account.value = await activeAccount();
    isReady.value = true;
  } catch (cause) {
    accountError.value = messageFor(cause);
  }
});

async function logout() {
  if (isSigningOut.value) return;
  isSigningOut.value = true;
  accountError.value = '';
  try {
    await signOut();
    lastUsername.value = account.value?.username ?? '';
    account.value = null;
  } catch (cause) {
    accountError.value = messageFor(cause);
  } finally {
    isSigningOut.value = false;
  }
}
</script>

<template>
  <ErrorBanner v-if="accountError" class="account-error" :message="accountError" @dismiss="isReady ? accountError = '' : undefined" />
  <OrbitWorkspace v-if="account" :key="account.id" :account-id="account.id" :username="account.username" @sign-out="logout" />
  <LoginView v-else-if="isReady" :initial-username="lastUsername" @authenticated="account = $event" />
</template>

<style scoped>
.account-error { position: fixed; inset: 0 0 auto; z-index: 10; }
</style>
