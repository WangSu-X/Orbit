import { Channel, invoke } from '@tauri-apps/api/core';

import { messageFor } from '../utils/errors';

type SocketEvent =
  | { type: 'open' }
  | { type: 'message'; text: string }
  | { type: 'error'; message: string }
  | { type: 'close'; code: number };

export function pinnedWebSocket(fingerprint: string): typeof WebSocket {
  // tRPC uses the WebSocket event, state and text-frame APIs.
  return class PinnedWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly OPEN = PinnedWebSocket.OPEN;
    readyState = PinnedWebSocket.CONNECTING;
    private readonly id = crypto.randomUUID();
    private writes: Promise<void>;

    constructor(address: string) {
      super();
      const events = new Channel<SocketEvent>();
      events.onmessage = (event) => {
        if (this.readyState === PinnedWebSocket.CLOSED) return;
        switch (event.type) {
          case 'open':
            if (this.readyState === PinnedWebSocket.CONNECTING) {
              this.readyState = this.OPEN;
              this.dispatchEvent(new Event('open'));
            }
            break;
          case 'message':
            if (this.readyState === this.OPEN) this.dispatchEvent(new MessageEvent('message', { data: event.text }));
            break;
          case 'error':
            this.dispatchEvent(new ErrorEvent('error', { message: event.message }));
            break;
          case 'close':
            this.finish(event.code);
            break;
        }
      };
      this.writes = invoke<void>('open_pinned_socket', { id: this.id, address, fingerprint, events })
        .catch((cause) => this.fail(cause));
    }

    send(text: string) {
      if (this.readyState === this.OPEN) this.write(text);
    }

    close() {
      if (this.readyState >= PinnedWebSocket.CLOSING) return;
      if (this.readyState === PinnedWebSocket.CONNECTING) this.dispatchEvent(new Event('error'));
      this.readyState = PinnedWebSocket.CLOSING;
      this.write(null);
    }

    private write(text: string | null) {
      this.writes = this.writes.then(async () => {
        if (this.readyState !== PinnedWebSocket.CLOSED) {
          await invoke('write_pinned_socket', { id: this.id, text });
        }
      }).catch((cause) => this.fail(cause));
    }

    private fail(cause: unknown) {
      if (this.readyState === PinnedWebSocket.CLOSED) return;
      this.dispatchEvent(new ErrorEvent('error', { message: messageFor(cause) }));
      this.finish(1006);
    }

    private finish(code: number) {
      this.readyState = PinnedWebSocket.CLOSED;
      this.dispatchEvent(new CloseEvent('close', { code }));
    }
  } as unknown as typeof WebSocket;
}
