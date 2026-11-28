<script setup lang="ts">
import { Orbit } from 'lucide-vue-next';
import { ref } from 'vue';

import { hasAccounts, registerAccount, signIn } from '../store/accounts';
import type { Account } from '../store/accounts';
import { messageFor } from '../utils/errors';

const props = defineProps<{ initialUsername: string }>();
const emit = defineEmits<{ authenticated: [account: Account] }>();
const registering = ref(!hasAccounts());
const username = ref(props.initialUsername);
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
    const account = await (registering.value ? registerAccount : signIn)(username.value, password.value);
    password.value = '';
    confirmation.value = '';
    emit('authenticated', account);
  } catch (cause) { error.value = messageFor(cause); }
  finally { busy.value = false; }
}
</script>

<template>
  <main class="account-screen">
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
