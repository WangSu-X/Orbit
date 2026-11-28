import { isTauri } from '@tauri-apps/api/core';
import type { AgentMode, HarnessBackend } from '@orbit/host/protocol';

export interface ServerInput {
  name: string;
  address: string;
}

export interface ServerProfile extends ServerInput { id: string }
type LegacyServer = {
  id: string;
  name?: string;
  host?: string;
  hostPort?: number;
  forwardedPort?: number;
};

export interface AgentSettings {
  name: string;
  backend: HarnessBackend;
  cwd: string;
  instructions: string;
  mode: AgentMode;
}

export interface AgentInput extends AgentSettings {
  serverId: string | null;
  avatar?: string;
}

export interface PrivateChat {
  conversationId: string;
  applied: string;
  sessionId?: string;
}

export interface LocalAgent extends AgentInput {
  id: string;
  createdAt: string;
  chats: Record<string, PrivateChat>;
}

export interface Catalog {
  servers: ServerProfile[];
  agents: LocalAgent[];
  selectedId: string | null;
  legacyConversation?: string;
}

export const emptyServer: ServerInput = {
  name: '', address: '',
};

export const emptyAgent: AgentInput = {
  name: '', serverId: null, backend: 'codex', cwd: '', instructions: '', mode: 'read-only',
};

const storageKey = 'orbit.catalog.v1';

const catalogKey = (accountId: string) => `${storageKey}:${accountId}`;

function readCatalog(accountId?: string): Catalog {
  const initial: Catalog = { servers: [], agents: [], selectedId: null };
  try {
    const saved = localStorage.getItem(accountId ? catalogKey(accountId) : storageKey);
    if (saved) {
      const catalog = JSON.parse(saved) as Omit<Catalog, 'servers'> & { servers: (ServerProfile | LegacyServer)[] };
      if (Array.isArray(catalog?.servers) && Array.isArray(catalog?.agents)) {
        return {
          ...catalog,
          servers: catalog.servers.map((server) => 'address' in server ? server : migrateServer(server)),
        };
      }
    }
    if (accountId) return initial;
    const profile = JSON.parse(localStorage.getItem('orbit.profile') || 'null') as Omit<LegacyServer, 'id'> | null;
    if (profile?.host) {
      initial.servers.push(migrateServer({ ...profile, id: crypto.randomUUID() }));
    }
  } catch { /* A profile can be created when local storage is unavailable. */ }
  return initial;
}

function migrateServer(server: LegacyServer): ServerProfile {
  let host = server.host;
  if (host === '::1' || host === '[::1]') host = 'localhost';
  else if (host?.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  const address = isTauri() && host
    ? `${host}:${server.hostPort ?? 8787}`
    : `127.0.0.1:${server.forwardedPort ?? 18787}`;
  return { id: server.id, name: server.name || host || '本机', address: normalizeServerAddress(address) };
}

export function loadCatalog(accountId: string) {
  return readCatalog(accountId);
}

export function migrateCatalog(accountId: string) {
  const catalog = readCatalog();
  catalog.legacyConversation = localStorage.getItem('orbit.active-conversation') ?? undefined;
  localStorage.setItem(catalogKey(accountId), JSON.stringify(catalog));
}

export function saveCatalog(accountId: string, catalog: Catalog) {
  try { localStorage.setItem(catalogKey(accountId), JSON.stringify(catalog)); }
  catch { /* The catalog remains available for the current session. */ }
}

export function signature({ name, backend, cwd, instructions, mode }: AgentSettings) {
  return JSON.stringify([name, backend, cwd, instructions, mode]);
}

export function agentSettings({ name, backend, cwd, instructions, mode }: AgentSettings): AgentSettings {
  return { name, backend, cwd, instructions, mode };
}

export function normalizeServerAddress(value: string) {
  const invalid = '请输入有效的服务器地址。';
  const address = value.trim();
  if (!address || address.length > 2048 || /[?#\\\s]/.test(address)) throw new Error(invalid);
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address);
  const authority = address.split('/')[0];
  let url: URL;
  try { url = new URL(hasScheme ? address : `wss://${address}`); }
  catch { throw new Error(invalid); }
  if (url.username || url.password || url.port === '0' || !['/', '/orbit', '/orbit/'].includes(url.pathname)) {
    throw new Error(invalid);
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (!hasScheme) {
    if (loopback) url.protocol = 'ws:';
    if (!/:\d+$/.test(authority)) url.port = '8787';
    else if (loopback && !url.port && authority.endsWith(':443')) url.port = '443';
  }
  if (url.protocol === 'ws:' && !loopback) throw new Error('远程 Compute 需要使用 wss:// 地址。');
  if (url.protocol === 'ws:' && url.hostname === '[::1]' && isTauri()) {
    throw new Error('桌面客户端请使用 localhost 或 wss:// 地址。');
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error(invalid);
  url.pathname = '/orbit';
  return url.href;
}

export function serverAddress({ address }: ServerProfile) {
  return new URL(address).origin;
}
