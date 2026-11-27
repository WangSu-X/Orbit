import { migrateCatalog } from './catalog';

export interface Account {
  id: string;
  username: string;
}
interface StoredAccount extends Account {
  salt: string;
  digest: string;
}

const accountsKey = 'orbit.accounts.v1';
const sessionKey = 'orbit.account-session.v1';
const usernameKey = (username: string) => username.trim().normalize('NFKC').toLowerCase();

function readAccounts(): StoredAccount[] {
  const saved = localStorage.getItem(accountsKey);
  return saved ? JSON.parse(saved) : [];
}

export function hasAccounts() {
  try { return readAccounts().length > 0; }
  catch { return true; }
}

export function activeAccount() {
  try {
    const id = sessionStorage.getItem(sessionKey);
    const account = readAccounts().find((entry) => entry.id === id);
    return account ? { id: account.id, username: account.username } : null;
  } catch { return null; }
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

function startSession({ id, username }: Account) {
  sessionStorage.setItem(sessionKey, id);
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
  localStorage.setItem(accountsKey, JSON.stringify([...accounts, account]));
  return startSession(account);
}

export async function signIn(username: string, password: string) {
  const account = readAccounts().find((entry) => usernameKey(entry.username) === usernameKey(username));
  if (!account || await passwordDigest(password, account.salt) !== account.digest) {
    throw new Error('用户名或密码不正确。');
  }
  return startSession(account);
}

export function signOut() {
  sessionStorage.removeItem(sessionKey);
}
