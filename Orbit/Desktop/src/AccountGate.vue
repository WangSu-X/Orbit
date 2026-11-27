<script setup lang="ts">
import { Orbit } from 'lucide-vue-next';
import { ref } from 'vue';
import App from './App.vue';
import { activeAccount, hasAccounts, registerAccount, signIn, signOut } from './accounts';
import { messageFor } from './orbit';

const account = ref(activeAccount());
const registering = ref(!hasAccounts());
const username = ref('');
const password = ref('');
const confirmation = ref('');
const error = ref('');
const busy = ref(false);

function changeMode(register: boolean) {
  registering.value = register;
  password.value = '';
  confirmation.value = '';
  error.value = '';
}

async function submit() {
  if (busy.value) return;
  error.value = '';
  if (registering.value && password.value !== confirmation.value) {
    error.value = '两次输入的密码不一致。';
    return;
  }
  busy.value = true;
  try {
    account.value = await (registering.value ? registerAccount : signIn)(username.value, password.value);
    password.value = '';
    confirmation.value = '';
  } catch (cause) { error.value = messageFor(cause); }
  finally { busy.value = false; }
}

function logout() {
  username.value = account.value?.username ?? '';
  signOut();
  account.value = null;
  changeMode(false);
}
</script>

<template>
  <App v-if="account" :key="account.id" :account-id="account.id" :username="account.username" @sign-out="logout" />
  <main v-else class="account-screen">
    <section class="account-card" aria-labelledby="account-title">
      <div class="brand">
        <span class="brand-mark"><Orbit :size="19" :stroke-width="1.8" /></span>
        <span>Orbit</span>
      </div>
      <h1 id="account-title">{{ registering ? '创建本机账户' : '登录 Orbit' }}</h1>
      <form class="form" @submit.prevent="submit">
        <label>用户名<input v-model="username" autocomplete="username" required maxlength="40" :disabled="busy" /></label>
        <label>密码<input v-model="password" type="password" :autocomplete="registering ? 'new-password' : 'current-password'" required :minlength="registering ? 8 : undefined" maxlength="256" :disabled="busy" /></label>
        <label v-if="registering">确认密码<input v-model="confirmation" type="password" autocomplete="new-password" required maxlength="256" :disabled="busy" /></label>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        <button class="primary" type="submit" :disabled="busy">{{ registering ? '注册' : '登录' }}</button>
        <button class="secondary" type="button" :disabled="busy" @click="changeMode(!registering)">
          {{ registering ? '用现有账户登录' : '创建账户' }}
        </button>
      </form>
    </section>
  </main>
</template>
