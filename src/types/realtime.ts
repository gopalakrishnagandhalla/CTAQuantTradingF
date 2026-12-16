import type {
  ExchangeId,
  MarketStreamStatus,
  PaperTrade,
  PublishedResearchSignal,
  SignalNotificationRecord,
  SignalNotificationsSummary,
  SignalStoreSummary,
  StreamTickerTick,
  TelegramSignalScorecardReport,
  WorkerCycleSummary,
  WorkerStatusSnapshot,
} from './market.ts';

export type WsConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export type RealtimeServerMessage =
  | {
      type: 'init';
      data: {
        signals: PublishedResearchSignal[];
        scorecard: TelegramSignalScorecardReport;
        streamStatus: MarketStreamStatus;
        workerStatus: WorkerStatusSnapshot;
        serverUtcTime: string;
        signal_approved: false;
        execution_enabled: false;
      };
    }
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
      type: 'scorecard:updated';
      data: {
        scorecard: TelegramSignalScorecardReport;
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
    }
  | {
      type: 'pong';
      data: {
        serverUtcTime: string;
      };
    };

export type RealtimeClientMessage =
  | {
      type: 'subscribe';
      canonicalAssetId: string;
      exchange?: ExchangeId;
    }
  | {
      type: 'ping';
    }
  | {
      type: 'request_sync';
    };
