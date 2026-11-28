import { createTRPCClient, createWSClient, wsLink } from '@trpc/client';
import superjson from 'superjson';

import type { AppRouter } from '@orbit/host/router';

import { pinnedWebSocket } from './pinned-socket';

export function rpcLink(
  address: string, password: string, fingerprint: string | undefined,
  callback: { open: () => void; close: (cause?: { code?: number; message?: string }) => void },
) {
  const ws = createWSClient({
    url: address,
    connectionParams: { password },
    WebSocket: fingerprint ? pinnedWebSocket(fingerprint) : undefined,
    onOpen: callback.open,
    onClose: callback.close,
    onError: (event) => callback.close({ message: event instanceof ErrorEvent ? event.message : undefined }),
    retryDelayMs: (count) => Math.min(500 * 2 ** count, 4500),
  });
  const rpc = createTRPCClient<AppRouter>({ links: [wsLink({ client: ws, transformer: superjson })] });
  return { ws, rpc };
}
