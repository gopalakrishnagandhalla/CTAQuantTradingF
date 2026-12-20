import type { ExchangeId } from '../types/market.ts';
import type {
  RealtimeClientMessage,
  RealtimeServerMessage,
  WsConnectionState,
} from '../types/realtime.ts';

export function resolveRealtimeWsUrl(apiBaseUrl: string): string {
  const trimmed = (apiBaseUrl || '').trim();
  if (trimmed && /^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return `${wsProto}//${parsed.host}${basePath}/ws`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

export interface RealtimeClientCallbacks {
  onStateChange: (state: WsConnectionState) => void;
  onMessage: (message: RealtimeServerMessage) => void;
  /** Optional async provider returning a short-lived single-use WS ticket */
  getWsTicket?: () => Promise<string | null>;
}

export class RealtimeWsClient {
  private url: string;
  private callbacks: RealtimeClientCallbacks;
  private ws: WebSocket | null = null;
  private destroyed = false;
  private connecting = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private desiredSubscriptions = new Map<string, { canonicalAssetId: string; exchange?: ExchangeId }>();

  constructor(url: string, callbacks: RealtimeClientCallbacks) {
    this.url = url;
    this.callbacks = callbacks;
  }

  public connect(): void {
    if (this.destroyed || this.connecting) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.callbacks.onStateChange(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    if (this.callbacks.getWsTicket) {
      this.connecting = true;
      void this.callbacks
        .getWsTicket()
        .then((ticket) => {
          this.connecting = false;
          if (this.destroyed) return;
          if (!ticket) {
            this.scheduleReconnect();
            return;
          }
          const sep = this.url.includes('?') ? '&' : '?';
          this.openSocket(`${this.url}${sep}ticket=${encodeURIComponent(ticket)}`);
        })
        .catch(() => {
          this.connecting = false;
          if (!this.destroyed) this.scheduleReconnect();
        });
      return;
    }

    this.openSocket(this.url);
  }

  private openSocket(targetUrl: string): void {
    if (this.destroyed) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(targetUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.addEventListener('open', () => {
      if (this.destroyed || this.ws !== socket) return;
      this.reconnectAttempt = 0;
      this.callbacks.onStateChange('connected');

      // Replay active subscriptions upon (re)connect
      for (const sub of this.desiredSubscriptions.values()) {
        this.sendRaw({
          type: 'subscribe',
          canonicalAssetId: sub.canonicalAssetId,
          exchange: sub.exchange,
        });
      }

      this.clearPingTimer();
      this.pingTimer = window.setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.sendRaw({ type: 'ping' });
        }
      }, 25_000);
    });

    socket.addEventListener('message', (ev) => {
      if (this.destroyed || this.ws !== socket) return;
      try {
        const parsed = JSON.parse(String(ev.data)) as RealtimeServerMessage;
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
          this.callbacks.onMessage(parsed);
        }
      } catch {
        // Ignore malformed server frame
      }
    });

    socket.addEventListener('close', () => {
      if (this.ws === socket) {
        this.ws = null;
      }
      this.clearPingTimer();
      if (this.destroyed) {
        this.callbacks.onStateChange('disconnected');
        return;
      }
      this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      // Close event handles transition + backoff scheduling cleanly
    });
  }

  public subscribe(canonicalAssetId: string, exchange?: ExchangeId): void {
    const clean = canonicalAssetId.toUpperCase().trim();
    if (!/^[A-Z0-9]{2,15}$/.test(clean)) return;
    const key = `${exchange ?? 'ALL'}:${clean}`;
    this.desiredSubscriptions.set(key, { canonicalAssetId: clean, exchange });
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: 'subscribe', canonicalAssetId: clean, exchange });
    }
  }

  public requestSync(): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: 'request_sync' });
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.clearPingTimer();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client cleanup');
      } catch {
        // ignore close error
      }
      this.ws = null;
    }
    this.callbacks.onStateChange('disconnected');
  }

  private sendRaw(payload: RealtimeClientMessage): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // ignore send errors on closing sockets
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer !== null) return;
    this.reconnectAttempt += 1;
    this.callbacks.onStateChange('reconnecting');
    const delayMs = Math.min(15_000, 1_000 * Math.pow(2, Math.min(4, this.reconnectAttempt - 1)));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }
}
