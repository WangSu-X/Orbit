import { createTRPCClient, createWSClient, wsLink } from '@trpc/client';
import superjson from 'superjson';

import type { AppRouter } from '@orbit/host/router';

export function rpcLink(address: string, password: string, callback: { open: () => void; close: (cause?: { code?: number }) => void }) {
  const ws = createWSClient({
    url: address,
    connectionParams: { password },
    onOpen: callback.open,
    onClose: callback.close,
    onError: () => callback.close(),
    retryDelayMs: (count) => Math.min(500 * 2 ** count, 4500),
  });
  const rpc = createTRPCClient<AppRouter>({ links: [wsLink({ client: ws, transformer: superjson })] });
  return { ws, rpc };
}
