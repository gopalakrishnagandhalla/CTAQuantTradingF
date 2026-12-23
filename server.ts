import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { apiHealthMiddleware, getApiHealthMetrics, recordRateLimitRejection } from './server/monitoring/apiMetrics.ts';
import { recordSecurityAuditEvent } from './server/monitoring/securityAudit.ts';
import { checkAndDispatchScheduledDigests } from './server/engines/performanceDigest.ts';
import { marketStreamManager } from './server/providers/streamManager.ts';
import { attachRealtimeWsHub } from './server/realtime/wsHub.ts';
import { createApiRouter } from './server/routes/api.ts';
import { listPublishedSignals } from './server/storage/signalPublicationStore.ts';
import { crowdFadeWorker } from './server/worker/crowdFadeWorker.ts';
import { scanWorker } from './server/worker/scanWorker.ts';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Lightweight per-IP sliding window rate limiter for /api routes
const ipHits = new Map<string, { count: number; windowStart: number }>();
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 120;

function apiRateLimiter(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const entry = ipHits.get(ip);

  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    ipHits.set(ip, { count: 1, windowStart: now });
    next();
    return;
  }

  entry.count += 1;
  if (entry.count > RATE_MAX_REQUESTS) {
    recordRateLimitRejection();
    recordSecurityAuditEvent({
      eventType: 'RATE_LIMIT_EXCEEDED',
      severity: 'WARN',
      ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'BLOCKED',
      detail: `Global /api rate limit exceeded (${entry.count}/${RATE_MAX_REQUESTS})`,
    });
    res.status(429).json({
      error: 'Too many API requests from this client. Please wait before retrying.',
      retryAfterSec: Math.ceil((entry.windowStart + RATE_WINDOW_MS - now) / 1000),
    });
    return;
  }
  next();
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Baseline security headers (avoid X-Frame-Options to remain compatible with preview iframe)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    next();
  });

  app.use(express.json({ limit: '512kb' }));

  // Lightweight Cloud Run / container liveness endpoint
  app.get('/healthz', (_req: Request, res: Response) => {
    const metrics = getApiHealthMetrics();
    res.status(200).json({
      ok: true,
      service: 'CTAQuantTrading',
      mode: IS_PROD ? 'production' : 'development',
      uptimeSec: metrics.uptimeSec,
      executionEnabled: false,
      signalApprovedDefault: false,
      timestamp: new Date().toISOString(),
    });
  });

  // Mount API routes with metrics + rate limiting
  app.use('/api', apiHealthMiddleware, apiRateLimiter, createApiRouter());

  // Sanitized error handler (never leaks stack traces)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const isSyntax = err instanceof SyntaxError && 'body' in err;
    res.status(isSyntax ? 400 : 500).json({
      error: isSyntax ? 'Malformed JSON payload' : 'Internal server error',
      timestamp: new Date().toISOString(),
    });
  });

  const httpServer = http.createServer(app);

  if (!IS_PROD) {
    const hmrEnabled = process.env.ENABLE_HMR === 'true' && process.env.DISABLE_HMR !== 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ...(hmrEnabled ? { ws: { server: httpServer } } : { hmr: false, ws: false }),
      },
      appType: 'spa',
    });

    if (!hmrEnabled) {
      app.use((req: Request, res: Response, next: NextFunction) => {
        if (req.path === '/sw.js') {
          res.status(200);
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(
            "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>{e.waitUntil(caches.keys().then((ks)=>Promise.all(ks.map((k)=>caches.delete(k)))).then(()=>self.registration.unregister()));});\n"
          );
          return;
        }
        if (req.path === '/manifest.webmanifest') {
          res.status(200);
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(
            JSON.stringify({
              id: '/',
              name: 'CTAQuantTrading Terminal',
              short_name: 'CTAQuant',
              start_url: '/',
              scope: '/',
              display: 'standalone',
              theme_color: '#080E1A',
              background_color: '#080E1A',
              icons: [
                { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
                { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
              ],
            })
          );
          return;
        }
        if (req.path === '/@vite-plugin-pwa/pwa-entry-point-loaded') {
          res.status(200);
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end('export default function registerDevSW() {}\n');
          return;
        }
        if (req.path === '/@vite/client') {
          vite
            .transformRequest('/@vite/client')
            .then((result) => {
              if (!result?.code) {
                next();
                return;
              }
              const safeCode = result.code
                .replace(
                  'ws.send(JSON.stringify(data));',
                  'if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));'
                )
                .replace(
                  'transport.connect(createHMRHandler(handleMessage));',
                  '/* Vite HMR WebSocket disabled in proxied dev environment */'
                )
                .replace(
                  'this.transport.send(payload).catch((err) => {',
                  'Promise.resolve().catch((err) => {'
                );
              res.status(200);
              res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store');
              res.end(safeCode);
            })
            .catch(() => next());
          return;
        }
        next();
      });
    }

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir, { index: 'index.html' }));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  // Initialize background scan worker (auto-starts 3-profile scanner on fresh boot or resumes prior running state)
  const initialWorkerState = scanWorker.initializeOnStartup();
  if (initialWorkerState.schedulerActive && process.env.DISABLE_AUTO_SCAN_CYCLE !== 'true') {
    const bootCycleTimer = setTimeout(() => {
      void scanWorker.runCycle('RECOVERY').catch(() => undefined);
    }, 5_000);
    bootCycleTimer.unref();
  }

  const wsHub = attachRealtimeWsHub(httpServer, { autoStartMarketStreams: true, path: '/ws' });

  // Auto-subscribe any active published signals on server boot so live ticks begin immediately
  const activeSignals = listPublishedSignals({ activeOnly: true, limit: 15 }).signals;
  if (activeSignals.length > 0) {
    marketStreamManager.ensureAssetsSubscribed(
      activeSignals.map((s) => s.canonicalAssetId),
      undefined,
      { enableFallbackPoll: true }
    );
  }

  // Check scheduled Telegram performance digests every 60s independently of scan worker pause state
  const digestTimer = setInterval(() => {
    void checkAndDispatchScheduledDigests().catch(() => undefined);
  }, 60_000);
  digestTimer.unref();

  // Crowd Fade paper test: records simulated trades only, never places orders
  if (process.env.DISABLE_CROWD_FADE_PAPER !== 'true') crowdFadeWorker.start();

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `CTAQuantTrading server listening on http://0.0.0.0:${PORT} + ws://0.0.0.0:${PORT}/ws (${IS_PROD ? 'production' : 'development'})`
    );
  });

  const gracefulShutdown = () => {
    clearInterval(digestTimer);
    wsHub.close();
    scanWorker.shutdown();
    crowdFadeWorker.stop();
    httpServer.close(() => process.exit(0));
  };
  process.once('SIGTERM', gracefulShutdown);
  process.once('SIGINT', gracefulShutdown);
}

startServer().catch((err) => {
  console.error('Failed to start CTAQuantTrading server:', err instanceof Error ? err.message : 'Unknown error');
  process.exit(1);
});
