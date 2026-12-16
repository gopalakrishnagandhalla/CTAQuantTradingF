import { EventEmitter } from 'events';
import type {
  MarketStreamStatus,
  PaperTrade,
  PublishedResearchSignal,
  SignalNotificationRecord,
  SignalNotificationsSummary,
  SignalStoreSummary,
  StreamTickerTick,
  WorkerCycleSummary,
  WorkerStatusSnapshot,
} from '../../src/types/market.ts';

export type ServerRealtimeEvent =
  | {
      type: 'tick:update';
      data: {
        tick: StreamTickerTick;
        emittedAt: string;
      };
    }
  | {
      type: 'stream:status';
      data: {
        streamStatus: MarketStreamStatus;
        emittedAt: string;
      };
    }
  | {
      type: 'signal:published';
      data: {
        signal: PublishedResearchSignal;
        summary: SignalStoreSummary;
        emittedAt: string;
        signal_approved: false;
        execution_enabled: false;
      };
    }
  | {
      type: 'signal:lifecycle';
      data: {
        signal: PublishedResearchSignal;
        summary: SignalStoreSummary;
        emittedAt: string;
        signal_approved: false;
        execution_enabled: false;
      };
    }
  | {
      type: 'scorecard:dirty';
      data: {
        reason: string;
        emittedAt: string;
      };
    }
  | {
      type: 'notification:created';
      data: {
        notification: SignalNotificationRecord;
        summary: SignalNotificationsSummary;
        emittedAt: string;
        signal_approved: false;
        execution_enabled: false;
      };
    }
  | {
      type: 'worker:cycle';
      data: {
        workerStatus: WorkerStatusSnapshot;
        cycle: WorkerCycleSummary;
        emittedAt: string;
      };
    }
  | {
      type: 'paper:updated';
      data: {
        trade: PaperTrade;
        action: 'CREATED' | 'CLOSED' | 'JOURNAL_UPDATED';
        emittedAt: string;
        execution_enabled: false;
      };
    };

class ServerRealtimeEventBus {
  private emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(50);
  }

  public emit(event: ServerRealtimeEvent): void {
    try {
      this.emitter.emit('realtime', event);
    } catch {
      // Never propagate listener failures to storage or exchange loops
    }
  }

  public subscribe(listener: (event: ServerRealtimeEvent) => void): () => void {
    const safeListener = (event: ServerRealtimeEvent) => {
      try {
        listener(event);
      } catch {
        // Isolate subscriber exceptions so sibling listeners still receive events
      }
    };
    this.emitter.on('realtime', safeListener);
    return () => {
      this.emitter.off('realtime', safeListener);
    };
  }
}

export const realtimeEventBus = new ServerRealtimeEventBus();
