import type { AgentMode, HarnessBackend } from '@orbit/host/protocol';

export interface ServerInput {
  name: string;
  host: string;
  username: string;
  sshPort: number;
  hostPort: number;
  identityFile: string;
  forwardedPort: number;
}

export interface ServerProfile extends ServerInput { id: string }

export interface AgentSettings {
  name: string;
  backend: HarnessBackend;
  cwd: string;
  instructions: string;
  mode: AgentMode;
}

export interface AgentInput extends AgentSettings { serverId: string | null }

export interface PrivateChat {
  conversationId: string;
  applied: string;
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
}

export const emptyServer: ServerInput = {
  name: '', host: '', username: '', sshPort: 22, hostPort: 8787, identityFile: '', forwardedPort: 18787,
};

export const emptyAgent: AgentInput = {
  name: '', serverId: null, backend: 'codex', cwd: '', instructions: '', mode: 'read-only',
};

const storageKey = 'orbit.catalog.v1';

export function loadCatalog(): Catalog {
  const initial: Catalog = { servers: [], agents: [], selectedId: null };
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) {
      const catalog = JSON.parse(saved) as Catalog;
      if (Array.isArray(catalog?.servers) && Array.isArray(catalog?.agents)) return catalog;
    }
    const profile = JSON.parse(localStorage.getItem('orbit.profile') || 'null') as Partial<ServerInput> | null;
    if (profile?.host && profile.username) {
      const { host, username } = profile;
      initial.servers.push({
        id: crypto.randomUUID(), host, username,
        name: profile.name || host,
        sshPort: profile.sshPort ?? 22,
        hostPort: profile.hostPort ?? 8787,
        identityFile: profile.identityFile ?? '',
        forwardedPort: profile.forwardedPort ?? 18787,
      });
      saveCatalog(initial);
    }
  } catch { /* A profile can be created when local storage is unavailable. */ }
  return initial;
}

export function saveCatalog(catalog: Catalog) {
  try { localStorage.setItem(storageKey, JSON.stringify(catalog)); }
  catch { /* The catalog remains available for the current session. */ }
}

export function signature({ name, backend, cwd, instructions, mode }: AgentSettings) {
  return JSON.stringify([name, backend, cwd, instructions, mode]);
}

export function agentSettings({ name, backend, cwd, instructions, mode }: AgentSettings): AgentSettings {
  return { name, backend, cwd, instructions, mode };
}

export function sameEndpoint(a: ServerInput, b: ServerInput, native: boolean) {
  return native
    ? a.host.toLowerCase() === b.host.toLowerCase() && a.username === b.username && a.sshPort === b.sshPort && a.hostPort === b.hostPort
    : a.forwardedPort === b.forwardedPort;
}

export function serverAddress(server: ServerProfile, native: boolean) {
  return native ? `${server.username}@${server.host}:${server.sshPort}` : `127.0.0.1:${server.forwardedPort}`;
}
