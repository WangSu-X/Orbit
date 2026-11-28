import { isTauri } from '@tauri-apps/api/core';

import type { AgentMode, ChatPreview, HarnessBackend } from '@orbit/host/protocol';

import { normalizeServerAddress } from '../api/address';

export interface ServerInput {
  name: string;
  address: string;
  fingerprint?: string;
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
  preview?: ChatPreview;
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
