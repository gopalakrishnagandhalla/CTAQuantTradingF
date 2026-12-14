import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildResearchOnlyAlertMessage,
  dispatchResearchAlert,
  getActiveCooldowns,
  getAlertHistory,
  resetAlertsForTests,
  retryAlertDelivery,
  setAlertsDataDirForTests,
  verifyTelegramCredentials,
} from '../server/engines/alerts.ts';
import {
  getProviderFailureLog,
  getProviderHealth,
  redactSensitiveTokens,
  resetProviderHealthForTests,
  safeFetchJson,
  setFetchImplementation,
} from '../server/providers/http.ts';
import { checkDatabaseHealth } from '../server/storage/health.ts';
import { saveHistoricalCandles, setHistoricalDataDirForTests } from '../server/storage/historicalStore.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function collectFilesRecursive(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

test('Phase 7: Research-only alert copy blocks guaranteed-outcome claims and enforces execution_enabled=false', () => {
  const msg = buildResearchOnlyAlertMessage({
    type: 'NEW_RESEARCH_CANDIDATE',
    canonicalAssetId: 'BTC',
    exchange: 'bybit',
    exchangeSymbol: 'BTCUSDT',
    summary: 'Guaranteed profit setup — buy now for a sure win on 1h breakout',
  });

  assert.match(msg, /RESEARCH ONLY — NOT A TRADE SIGNAL \| NO GUARANTEED OUTCOMES/);
  assert.match(msg, /signal_approved=false, execution_enabled=false/);
  assert.doesNotMatch(msg, /guaranteed profit/i);
  assert.doesNotMatch(msg, /buy now/i);
  assert.doesNotMatch(msg, /sure win/i);
});

test('Phase 7: Persistent alert history, duplicate suppression, cooldown expiry, and active cooldowns', async () => {
  const tmpDir = makeTempDir('cta-phase7-alerts-');
  setAlertsDataDirForTests(tmpDir);
  resetAlertsForTests();

  try {
    const t0 = 1_700_000_000_000;
    const first = await dispatchResearchAlert({
      type: 'MTF_ALIGNMENT',
      canonicalAssetId: 'ETH',
      exchange: 'bybit',
      exchangeSymbol: 'ETHUSDT',
      summary: 'HTF 4h and LTF 15m structure aligned on closed candles.',
      cooldownSec: 120,
      deliverTelegram: false,
      nowMs: t0,
    });
    assert.equal(first.deliveryStatus, 'LOGGED');
    assert.equal(first.executionEnabled, false);
    assert.equal(first.researchOnly, true);

    // Duplicate inside 120s cooldown must be suppressed
    const second = await dispatchResearchAlert({
      type: 'MTF_ALIGNMENT',
      canonicalAssetId: 'ETH',
      exchange: 'bybit',
      exchangeSymbol: 'ETHUSDT',
      summary: 'Duplicate check within cooldown window.',
      cooldownSec: 120,
      deliverTelegram: false,
      nowMs: t0 + 30_000,
    });
    assert.equal(second.deliveryStatus, 'SUPPRESSED_COOLDOWN');
    assert.equal(second.attempts, 0);

    const cooldowns = getActiveCooldowns(t0 + 30_000);
    assert.equal(cooldowns.length, 1);
    assert.equal(cooldowns[0].dedupeKey, 'MTF_ALIGNMENT:bybit:ETHUSDT');
    assert.equal(cooldowns[0].remainingSec, 90);

    // After cooldown expires, new dispatch succeeds
    const third = await dispatchResearchAlert({
      type: 'MTF_ALIGNMENT',
      canonicalAssetId: 'ETH',
      exchange: 'bybit',
      exchangeSymbol: 'ETHUSDT',
      summary: 'Post-cooldown research update.',
      cooldownSec: 120,
      deliverTelegram: false,
      nowMs: t0 + 125_000,
    });
    assert.equal(third.deliveryStatus, 'LOGGED');

    // Verify durable persistence on disk
    const persisted = getAlertHistory();
    assert.equal(persisted.length, 3);
    assert.ok(fs.existsSync(path.join(tmpDir, 'alerts-history.json')));
  } finally {
    setAlertsDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 7: Telegram disabled without credentials, failed delivery retry, and token redaction security PoC', async () => {
  const tmpDir = makeTempDir('cta-phase7-tg-');
  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevChat = process.env.TELEGRAM_CHAT_ID;
  setAlertsDataDirForTests(tmpDir);
  resetAlertsForTests();
  resetProviderHealthForTests();

  try {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;

    const disabledVerify = await verifyTelegramCredentials();
    assert.equal(disabledVerify.configured, false);
    assert.equal(disabledVerify.verified, false);

    const disabledAlert = await dispatchResearchAlert({
      type: 'INDEPENDENT_VERIFICATION_PASSED',
      canonicalAssetId: 'SOL',
      exchange: 'okx',
      exchangeSymbol: 'SOL-USDT-SWAP',
      summary: 'All 13 verifier checks passed (research only).',
      cooldownSec: 60,
      deliverTelegram: true,
      nowMs: 1_700_000_000_000,
    });
    assert.equal(disabledAlert.deliveryStatus, 'DISABLED_NO_CREDENTIALS');

    // Configure mock server-side credentials and simulate URL-leaking fetch failure
    const fakeSecretToken = '999888777:AAFakeAuditSecretTokenValue_XYZ123';
    process.env.TELEGRAM_BOT_TOKEN = fakeSecretToken;
    process.env.TELEGRAM_CHAT_ID = '-1001234567890';

    let shouldFail = true;
    setFetchImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { username: 'cta_research_bot' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (shouldFail) {
        // Intentionally throw an error containing the full bot URL with token (PoC for token leakage)
        throw new Error(`ECONNRESET while connecting to ${url}`);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const verified = await verifyTelegramCredentials();
    assert.equal(verified.configured, true);
    assert.equal(verified.verified, true);
    assert.equal(verified.botUsername, 'cta_research_bot');
    assert.ok(verified.chatIdMasked && !verified.chatIdMasked.includes('1234567890'));

    const failedAlert = await dispatchResearchAlert({
      type: 'LIQUIDITY_FILTER_PASSED',
      canonicalAssetId: 'AVAX',
      exchange: 'binance',
      exchangeSymbol: 'AVAXUSDT',
      summary: 'Order book slippage within threshold.',
      cooldownSec: 60,
      deliverTelegram: true,
      nowMs: 1_700_000_500_000,
    });
    assert.equal(failedAlert.deliveryStatus, 'FAILED');
    assert.equal(failedAlert.attempts, 1);

    // Security PoC verification: raw secret token must NEVER appear in alert error, provider health, or failure log
    assert.ok(failedAlert.lastError && !failedAlert.lastError.includes(fakeSecretToken));
    assert.match(failedAlert.lastError, /\[REDACTED\]/);

    const tgHealth = getProviderHealth('telegram');
    assert.ok(tgHealth.lastError && !tgHealth.lastError.includes(fakeSecretToken));

    const failureEvents = getProviderFailureLog(10);
    assert.ok(failureEvents.length >= 1);
    for (const ev of failureEvents) {
      assert.ok(!ev.error.includes(fakeSecretToken), 'Telegram token leaked into provider failure log');
    }

    // Retry delivery once upstream recovers
    shouldFail = false;
    const retried = await retryAlertDelivery(failedAlert.id);
    assert.ok(retried);
    assert.equal(retried.deliveryStatus, 'DELIVERED');
    assert.equal(retried.attempts, 2);
    assert.equal(retried.lastError, null);
  } finally {
    setFetchImplementation(null);
    if (prevToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = prevToken;
    else delete process.env.TELEGRAM_BOT_TOKEN;
    if (prevChat !== undefined) process.env.TELEGRAM_CHAT_ID = prevChat;
    else delete process.env.TELEGRAM_CHAT_ID;
    setAlertsDataDirForTests(null);
    resetProviderHealthForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 7 Security: SSRF host/protocol allowlist, token redaction helper, and path traversal confinement', async () => {
  await assert.rejects(
    () =>
      safeFetchJson({
        provider: 'test',
        url: 'https://169.254.169.254/latest/meta-data/',
        retries: 0,
      }),
    /Disallowed outbound host/
  );

  await assert.rejects(
    () =>
      safeFetchJson({
        provider: 'test',
        url: 'http://api.bybit.com/v5/market/time',
        retries: 0,
      }),
    /Disallowed protocol/
  );

  const redacted = redactSensitiveTokens(
    'Failed request https://api.telegram.org/bot123456789:ABCDEFGH_secret12345/sendMessage'
  );
  assert.ok(!redacted.includes('ABCDEFGH_secret12345'));
  assert.match(redacted, /\/bot\[REDACTED\]\/sendMessage/);

  const tmpHist = makeTempDir('cta-phase7-hist-');
  setHistoricalDataDirForTests(tmpHist);
  try {
    assert.throws(
      () =>
        saveHistoricalCandles({
          exchange: 'bybit',
          exchangeSymbol: '../../etc/passwd',
          timeframe: '1h',
          incomingCandles: [],
          source: 'test',
        }),
      /Invalid historical dataset identifier/
    );
  } finally {
    setHistoricalDataDirForTests(null);
    fs.rmSync(tmpHist, { recursive: true, force: true });
  }
});

test('Phase 7: Database health probe verifies read/write access and cleans up probe files', () => {
  const tmpDir = makeTempDir('cta-phase7-dbhealth-');
  try {
    const health = checkDatabaseHealth(tmpDir);
    assert.equal(health.dataDirAccessible, true);
    assert.equal(health.readWriteProbeOk, true);
    assert.equal(health.error, null);
    assert.ok(health.status === 'HEALTHY' || health.status === 'DEGRADED');
    const leftoverProbes = fs.readdirSync(tmpDir).filter((f) => f.startsWith('.db-health-probe'));
    assert.equal(leftoverProbes.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 7 Security: Frontend source and .env.example contain zero exposed secrets or server env reads', () => {
  const srcDir = path.resolve(process.cwd(), 'src');
  const srcFiles = collectFilesRecursive(srcDir, ['.ts', '.tsx']);
  assert.ok(srcFiles.length > 0);

  for (const file of srcFiles) {
    const content = fs.readFileSync(file, 'utf-8');
    assert.doesNotMatch(content, /process\.env\.TELEGRAM_BOT_TOKEN/, `Client reads TELEGRAM_BOT_TOKEN in ${file}`);
    assert.doesNotMatch(content, /process\.env\.COINGECKO_API_KEY/, `Client reads COINGECKO_API_KEY in ${file}`);
    assert.doesNotMatch(content, /import\.meta\.env\.VITE_TELEGRAM/, `Client uses VITE_TELEGRAM in ${file}`);
    assert.doesNotMatch(content, /bot\d{7,}:[A-Za-z0-9_-]{25,}/, `Hardcoded Telegram bot token in ${file}`);
    assert.doesNotMatch(content, /AIza[0-9A-Za-z_-]{35}/, `Hardcoded Google API key in ${file}`);
  }

  const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf-8');
  assert.match(envExample, /TELEGRAM_BOT_TOKEN=/);
  assert.match(envExample, /TELEGRAM_CHAT_ID=/);
  assert.doesNotMatch(envExample, /bot\d{7,}:[A-Za-z0-9_-]{25,}/);
  assert.doesNotMatch(envExample, /AIza[0-9A-Za-z_-]{35}/);
});
