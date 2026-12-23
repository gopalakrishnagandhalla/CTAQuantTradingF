import path from 'path';
import type { CrowdFadeTrade } from '../../src/types/crowdFade.ts';
import { atomicWriteJsonFile, readJsonFileSafe, withFileLock } from './fileMutex.ts';

interface PersistedCrowdFade {
  version: 1;
  trades: CrowdFadeTrade[];
}

let customDataDir: string | null = null;

export function setCrowdFadeDataDirForTests(dir: string | null): void {
  customDataDir = dir;
}

function filePath(): string {
  return path.resolve(customDataDir ?? path.join(process.cwd(), 'data'), 'crowd-fade.json');
}

function isPersisted(value: unknown): value is PersistedCrowdFade {
  return Boolean(value) && Array.isArray((value as Partial<PersistedCrowdFade>).trades);
}

/** Oldest first. Closed trades are never trimmed: the full record is the point of the paper test. */
export function listCrowdFadeTrades(): CrowdFadeTrade[] {
  return readJsonFileSafe(filePath(), isPersisted, { version: 1, trades: [] }).trades;
}

/** Adds the trade only if `allowed` still holds once the file is locked. */
export function insertCrowdFadeTrade(
  trade: CrowdFadeTrade,
  allowed: (existing: CrowdFadeTrade[]) => boolean
): Promise<boolean> {
  return withFileLock(filePath(), () => {
    const trades = listCrowdFadeTrades();
    if (trades.some((t) => t.id === trade.id) || !allowed(trades)) return false;
    atomicWriteJsonFile(filePath(), { version: 1, trades: [...trades, trade] });
    return true;
  });
}

export function saveCrowdFadeTrade(trade: CrowdFadeTrade): Promise<void> {
  return withFileLock(filePath(), () => {
    const trades = listCrowdFadeTrades().map((t) => (t.id === trade.id ? trade : t));
    atomicWriteJsonFile(filePath(), { version: 1, trades });
  });
}
