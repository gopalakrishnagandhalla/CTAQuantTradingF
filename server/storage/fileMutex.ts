import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export function ensureDirForFile(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Writes JSON atomically using a unique cryptographic suffix temp file + POSIX rename,
 * preventing concurrent writer filename collisions and partial file corruption.
 */
export function atomicWriteJsonFile(filePath: string, payload: unknown, pretty = false): void {
  ensureDirForFile(filePath);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    const serialized = pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
    fs.writeFileSync(tmpPath, serialized, 'utf-8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

export interface CorruptStorageWarning {
  filePath: string;
  backupPath: string | null;
  error: string;
  detectedAt: string;
}

const corruptStorageWarnings: CorruptStorageWarning[] = [];

export function getCorruptStorageWarnings(): CorruptStorageWarning[] {
  return [...corruptStorageWarnings];
}

export function clearCorruptStorageWarningsForTests(): void {
  corruptStorageWarnings.length = 0;
}

/**
 * Reads and validates a JSON file safely. If the file exists but cannot be parsed or
 * fails structural validation, preserves the corrupt original at `<file>.corrupt.<ts>.bak`
 * and logs a warning instead of silently discarding historical data on the next write.
 */
export function readJsonFileSafe<T>(
  filePath: string,
  validator: (parsed: unknown) => parsed is T,
  fallback: T
): T {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (validator(parsed)) {
      return parsed;
    }
    throw new Error('Parsed JSON failed schema validation');
  } catch (err) {
    const backupPath = `${filePath}.corrupt.${Date.now()}.bak`;
    let savedBackup: string | null = null;
    try {
      fs.copyFileSync(filePath, backupPath);
      savedBackup = backupPath;
    } catch {
      savedBackup = null;
    }
    const msg = err instanceof Error ? err.message : 'JSON parse error';
    corruptStorageWarnings.unshift({
      filePath,
      backupPath: savedBackup,
      error: msg,
      detectedAt: new Date().toISOString(),
    });
    if (corruptStorageWarnings.length > 50) {
      corruptStorageWarnings.length = 50;
    }
    console.warn(`[storage] Corrupt JSON detected at ${path.basename(filePath)} (${msg}); backup=${savedBackup ?? 'unavailable'}`);
    return fallback;
  }
}

interface LockMeta {
  lockId: string;
  pid: number;
  acquiredAtMs: number;
  expiresAtMs: number;
}

const inProcessQueues = new Map<string, Promise<unknown>>();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    return code === 'EPERM';
  }
}

function tryAcquireFileLock(lockFilePath: string, ttlMs: number): string | null {
  ensureDirForFile(lockFilePath);
  const now = Date.now();

  if (fs.existsSync(lockFilePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFilePath, 'utf-8')) as Partial<LockMeta>;
      const expired = typeof parsed.expiresAtMs !== 'number' || parsed.expiresAtMs <= now;
      const deadOwner = typeof parsed.pid !== 'number' || (parsed.pid !== process.pid && !isPidAlive(parsed.pid));
      if (expired || deadOwner) {
        fs.unlinkSync(lockFilePath);
      }
    } catch {
      try {
        fs.unlinkSync(lockFilePath);
      } catch {
        // ignore race
      }
    }
  }

  const lockId = `FLOCK-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const meta: LockMeta = {
    lockId,
    pid: process.pid,
    acquiredAtMs: now,
    expiresAtMs: now + Math.max(1000, ttlMs),
  };

  try {
    fs.writeFileSync(lockFilePath, JSON.stringify(meta), { flag: 'wx', encoding: 'utf-8' });
    return lockId;
  } catch {
    return null;
  }
}

function releaseFileLock(lockFilePath: string, lockId: string): void {
  try {
    if (!fs.existsSync(lockFilePath)) return;
    const parsed = JSON.parse(fs.readFileSync(lockFilePath, 'utf-8')) as Partial<LockMeta>;
    if (parsed.lockId === lockId) {
      fs.unlinkSync(lockFilePath);
    }
  } catch {
    // ignore cleanup failures
  }
}

/**
 * Serializes concurrent asynchronous mutations both in-process and across worker processes
 * using a queued in-process mutex + O_EXCL lock file with stale-lock recovery.
 */
export async function withFileLock<T>(
  targetFilePath: string,
  fn: () => Promise<T> | T,
  options?: { ttlMs?: number; timeoutMs?: number }
): Promise<T> {
  const resolvedTarget = path.resolve(targetFilePath);
  const lockFilePath = `${resolvedTarget}.lock`;
  const ttlMs = options?.ttlMs ?? 15_000;
  const timeoutMs = options?.timeoutMs ?? 5_000;

  const previous = inProcessQueues.get(resolvedTarget) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  inProcessQueues.set(resolvedTarget, previous.then(() => currentGate));

  await previous;
  let acquiredLockId: string | null = null;
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      acquiredLockId = tryAcquireFileLock(lockFilePath, ttlMs);
      if (acquiredLockId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!acquiredLockId) {
      throw new Error(`Timed out waiting for file lock on ${path.basename(resolvedTarget)}`);
    }
    return await fn();
  } finally {
    if (acquiredLockId) {
      releaseFileLock(lockFilePath, acquiredLockId);
    }
    releaseQueue();
    if (inProcessQueues.get(resolvedTarget) === currentGate) {
      inProcessQueues.delete(resolvedTarget);
    }
  }
}
