import { invoke, isTauri } from '@tauri-apps/api/core';

import { migrateCatalog } from './catalog';

export interface Account {
  id: string;
  username: string;
}
interface StoredAccount extends Account {
  salt: string;
  digest: string;
}
interface NativeAccounts {
  accounts: StoredAccount[];
  activeId: string | null;
  serverCredentials?: Record<string, Record<string, { password: string; fingerprint?: string }>>;
}

const accountsKey = 'orbit.accounts.v1';
const sessionKey = 'orbit.account-session.v1';
const isAndroidApp = isTauri() && /Android/i.test(navigator.userAgent);
let nativeAccounts: NativeAccounts = { accounts: [], activeId: null };
const usernameKey = (username: string) => username.trim().normalize('NFKC').toLowerCase();

function localAccounts(): StoredAccount[] {
  const saved = localStorage.getItem(accountsKey);
  return saved ? JSON.parse(saved) : [];
}

function readAccounts() {
  return isAndroidApp ? nativeAccounts.accounts : localAccounts();
}

async function saveNativeAccounts(accounts: StoredAccount[], activeId: string | null) {
  const next: NativeAccounts = { ...nativeAccounts, accounts, activeId };
  await invoke('write_native_accounts', { accounts: JSON.stringify(next) });
  nativeAccounts = next;
}

export function hasAccounts() {
  try { return readAccounts().length > 0; }
  catch { return true; }
}

export async function activeAccount() {
  if (isAndroidApp) {
    const saved = await invoke<string | null>('read_native_accounts');
    if (saved === null) {
      const previousSession = sessionStorage.getItem(sessionKey);
      await saveNativeAccounts(localAccounts(), previousSession);
      sessionStorage.removeItem(sessionKey);
    } else {
      nativeAccounts = JSON.parse(saved) as NativeAccounts;
      nativeAccounts.serverCredentials ??= {};
    }
    const account = nativeAccounts.accounts.find(({ id }) => id === nativeAccounts.activeId);
    return account ? { id: account.id, username: account.username } : null;
  }
  try {
    const id = sessionStorage.getItem(sessionKey);
    const account = readAccounts().find((entry) => entry.id === id);
    return account ? { id: account.id, username: account.username } : null;
  } catch { return null; }
}

export function savedServerCredentials(accountId: string): Record<string, { password: string; fingerprint?: string }> {
  if (!isAndroidApp) return {};
  return nativeAccounts.serverCredentials?.[accountId] ?? {};
}

export async function saveServerCredential(
  accountId: string, serverId: string, password: string, fingerprint: string | undefined,
) {
  if (!isAndroidApp) return;
  const serverCredentials = nativeAccounts.serverCredentials ??= {};
  const accountCredentials = serverCredentials[accountId] ??= {};
  accountCredentials[serverId] = { password, fingerprint };
  await saveNativeAccounts(nativeAccounts.accounts, nativeAccounts.activeId);
}

export async function removeServerCredential(accountId: string, serverId: string) {
  if (!isAndroidApp) return;
  const accountCredentials = nativeAccounts.serverCredentials?.[accountId];
  if (!accountCredentials?.[serverId]) return;
  delete accountCredentials[serverId];
  if (!Object.keys(accountCredentials).length) delete nativeAccounts.serverCredentials?.[accountId];
  await saveNativeAccounts(nativeAccounts.accounts, nativeAccounts.activeId);
}

async function passwordDigest(password: string, salt: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000,
    salt: Uint8Array.from(atob(salt), (character) => character.charCodeAt(0)),
  }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}

async function startSession({ id, username }: Account, accounts: StoredAccount[]) {
  if (isAndroidApp) await saveNativeAccounts(accounts, id);
  else sessionStorage.setItem(sessionKey, id);
  return { id, username };
}

export async function registerAccount(username: string, password: string) {
  username = username.trim().normalize('NFKC');
  if (!username || username.length > 40) throw new Error('请输入 1 至 40 个字符的用户名。');
  if (password.length < 8 || password.length > 256) throw new Error('请输入 8 至 256 个字符的密码。');

  const salt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const digest = await passwordDigest(password, salt);
  const accounts = readAccounts();
  if (accounts.some((account) => usernameKey(account.username) === usernameKey(username))) {
    throw new Error('此用户名已注册。');
  }

  const account = { id: crypto.randomUUID(), username, salt, digest };
  if (!accounts.length) migrateCatalog(account.id);
  const updated = [...accounts, account];
  if (!isAndroidApp) localStorage.setItem(accountsKey, JSON.stringify(updated));
  return startSession(account, updated);
}

export async function signIn(username: string, password: string) {
  const accounts = readAccounts();
  const account = accounts.find((entry) => usernameKey(entry.username) === usernameKey(username));
  if (!account || await passwordDigest(password, account.salt) !== account.digest) {
    throw new Error('用户名或密码不正确。');
  }
  return startSession(account, accounts);
}

export async function signOut() {
  if (isAndroidApp) await saveNativeAccounts(nativeAccounts.accounts, null);
  else sessionStorage.removeItem(sessionKey);
}
