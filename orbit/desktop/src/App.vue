<script setup lang="ts">
import { ref } from 'vue';

import OrbitWorkspace from './components/OrbitWorkspace.vue';
import { activeAccount, signOut } from './store/accounts';
import LoginView from './views/LoginView.vue';

const account = ref(activeAccount());
const lastUsername = ref('');

function logout() {
  lastUsername.value = account.value?.username ?? '';
  signOut();
  account.value = null;
}
</script>

<template>
  <OrbitWorkspace v-if="account" :key="account.id" :account-id="account.id" :username="account.username" @sign-out="logout" />
  <LoginView v-else :initial-username="lastUsername" @authenticated="account = $event" />
</template>
