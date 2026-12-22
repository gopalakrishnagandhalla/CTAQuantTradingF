# Preview Root Cause Audit

Date: 2026-12-21  
Workspace: `/app/applet`  
Safety locks confirmed unchanged: `executionEnabled: false`, `signalApprovedDefault: false` (`data/auto-signal-config.json`, `configVersion: 5`, `configHash: "46052535b2a1"`).

---

## 1. Confirmed Root Cause(s)

The application **builds, serves, and renders cleanly** in real headless Chromium across all three runtime paths tested (`http://127.0.0.1:3000/`, the Nginx proxy `http://127.0.0.1:8080/` with `/_aistudio-iframe.js`, and the production bundle `dist/` on `http://127.0.0.1:4173/`).

Two concrete, reproducible client/dev-server issues were found and fixed:

1. **Corrupted `localStorage` boot crash (`src/utils/storage.ts`)**: `loadSettings()`, `loadWatchlist()`, `loadJournal()`, `loadPaperTrades()`, and `loadScannerHistory()` trusted `JSON.parse()` output without shape validation. If a browser held a malformed JSON primitive/null (e.g., `ctaquant_settings_v1 = "null"` or an object where an array was expected), `<AppProvider>` crashed on initial mount before the dashboard could render.
2. **Dev-mode SPA HTML fallback for `/sw.js` and `/manifest.webmanifest` (`server.ts`)**: When `!hmrEnabled` (the default AI Studio dev environment), requests for `/sw.js` and `/manifest.webmanifest` fell through to Vite's SPA `index.html` (`text/html`), preventing stale production Workbox service workers from being replaced and unregistered cleanly in browsers that had previously loaded a built bundle.

One critical operational behavior was also confirmed:

3. **Non-HMR dev server requires explicit restart after edits**: Because `server.ts` configures Vite with `{ hmr: false, ws: false }`, edits to `src/*` were not served until `restart_dev_server` ran.

Two external factors explain why a user's browser Preview pane may still appear blank or unavailable even though the container app renders cleanly:

- The **Shared App URL** (`https://ais-pre-3pdmnkfz72bhq7trhydk7v-1021177201321.asia-east1.run.app/`) returns HTTP **`404`** (app is not published/shared yet).
- The **Development App URL** (`https://ais-dev-3pdmnkfz72bhq7trhydk7v-1021177201321.asia-east1.run.app/`) returns HTTP **`302`** redirecting to `/__cookie_check.html?return_url=...` (AI Studio's authenticated cookie gate). Browser-side cookie blocking, stale cached Service Workers from before the `/sw.js` fix, or an auth-gate issue inside the user's browser cannot be observed from inside the container.

---

## 2. Evidence & Exact Errors

- **Reproduced `localStorage` crash (before fix)**:
  - Seeded corrupted values: `ctaquant_settings_v1 = "null"`, `ctaquant_watchlist_v1 = "{}"`, `ctaquant_journal_v1 = "null"`, `ctaquant_paper_trades_v1 = "{}"`, `ctaquant_scanner_history_v1 = "123"`.
  - Exact runtime exception captured in headless Chromium:
    ```
    TypeError: Cannot read properties of null (reading 'enabledExchanges')
      at loadSettings (src/utils/storage.ts:60:13)
    ```
  - Rendered error fallback: `Terminal View Error: Cannot read properties of null (reading 'enabledExchanges')`.
  - Same test immediately after editing `src/utils/storage.ts` still reproduced the error until `restart_dev_server` ran; after restart it passed with `0` exceptions and `0` console errors (`rootLen=51974`).
- **External URL responses**:
  - `DEV_URL` (`https://ais-dev-3pdmnkfz72bhq7trhydk7v-1021177201321.asia-east1.run.app/`): HTTP `302` → `/__cookie_check.html?return_url=...` (sets `__SECURE-aistudio_auth_flow_may_set_cookies=true`).
  - `SHARED_URL` (`https://ais-pre-3pdmnkfz72bhq7trhydk7v-1021177201321.asia-east1.run.app/`): HTTP `404`.
- **Non-blocking auth-gated requests observed (expected behavior)**:
  - Unauthenticated `POST /api/analysis/run` triggered on `#analysis-lab` returned HTTP `401` (operator auth gate).
  - Bare unauthenticated `/ws` connection returned HTTP `401` (ticket auth).
  - `vite.config.ts:107` emits a non-fatal future-Vite warning regarding `__dirname`.

---

## 3. First Failing Network / Runtime Operation

- On a clean browser profile against `http://127.0.0.1:3000/` and `http://127.0.0.1:8080/`, there were **zero** failing initial-load requests and **zero** runtime exceptions.
- On a browser profile with corrupted `localStorage` (`ctaquant_settings_v1 = "null"`), the first failing runtime operation was `loadSettings()` reading `.enabledExchanges` off `null` inside `<AppProvider>` (now fixed).
- Externally, the first failing HTTP request against the **Shared App URL** is `GET /` returning `404` (unpublished); against the **Dev App URL**, `GET /` returns `302` to `/__cookie_check.html`.

---

## 4. Files Modified

- `/server.ts`
- `/src/utils/storage.ts`

No trading engines, signal logic, risk rules, Firebase configuration, API keys, user trading data, or `data/auto-signal-config.json` were modified.

---

## 5. Actual Code Fixes

- **`/server.ts` (lines 111–143)**: When `!hmrEnabled` in development mode, added explicit handlers for:
  - `GET /sw.js` → `200 application/javascript; charset=utf-8`, `Cache-Control: no-store`, serving a self-unregistering worker that deletes all Cache Storage entries (`caches.keys()`) and calls `self.registration.unregister()`.
  - `GET /manifest.webmanifest` → `200 application/manifest+json; charset=utf-8`, `Cache-Control: no-store`, serving valid manifest JSON (`CTAQuantTrading Terminal`, `start_url: "/"`, `theme_color: "#080E1A"`).
  - (Existing `GET /@vite-plugin-pwa/pwa-entry-point-loaded` stub at lines 144–150 remains intact: `export default function registerDevSW() {}`.)
- **`/src/utils/storage.ts` (lines 59–66, 76–125)**: Added `isPlainObject(value)` and `readArray<T>(key)` runtime type guards so `loadSettings()` safely merges only plain-object sections (`saved`, `enabledExchanges`, `enabledAlertTypes`) over `DEFAULT_USER_SETTINGS`, and `loadWatchlist()`, `loadJournal()`, `loadPaperTrades()`, and `loadScannerHistory()` always return arrays even when `localStorage` contains `null`, primitives, or objects.

---

## 6. Server Startup Results

- Environment: `NODE_ENV=development`, `PORT=8080`, `APP_URL=https://ais-dev-3pdmnkfz72bhq7trhydk7v-1021177201321.asia-east1.run.app`.
- App process: `tsx server.ts --port 3000 --host 0.0.0.0` listening on `0.0.0.0:3000` (restarted cleanly via `restart_dev_server` after the `src/utils/storage.ts` fix).
- Reverse proxy: `nginx/1.22.1` listening on `0.0.0.0:8080`, proxying `/` to `http://localhost:3000`, injecting `<script src="/_aistudio-iframe.js?v=b4dec409"></script>`, and adding `Content-Security-Policy: frame-ancestors 'self' https://aistudio.google.com https://makersuite.google.com ...`.

---

## 7. HTTP Endpoint Results

Verified on `http://127.0.0.1:8080` after restart (plus earlier direct `:3000` check):

| Endpoint | Status | Content-Type / Notes |
| --- | --- | --- |
| `/healthz` | `200` | `ok: true`, `mode: "development"`, `executionEnabled: false`, `signalApprovedDefault: false` |
| `/` | `200` | `text/html` |
| `/src/main.tsx` | `200` | `text/javascript` |
| `/@vite/client` | `200` | Valid JS |
| `/@react-refresh` | `200` | Valid JS |
| `/@vite-plugin-pwa/pwa-entry-point-loaded` | `200` | `application/javascript; charset=utf-8` (dev no-op stub) |
| `/@vite-plugin-pwa/virtual:pwa-register` | `200` | Valid JS |
| `/firebase-applet-config.json?import` | `200` | Valid JS (`projectId: nifty-arbor-r5zxv`, `hasApiKey: true`) |
| `/src/utils/storage.ts` | `200` | `text/javascript` |
| `/manifest.webmanifest` | `200` | `application/manifest+json; charset=utf-8`, `Cache-Control: no-store` |
| `/sw.js` | `200` | `application/javascript; charset=utf-8`, `Cache-Control: no-store` (222 bytes cleanup worker) |
| `DEV_URL` (external) | `302` | Redirects to `/__cookie_check.html?return_url=...` (AI Studio auth gate) |
| `SHARED_URL` (external) | `404` | Not published/shared yet |

Module graph walk from `/@vite/client` and `/src/main.tsx`:
- **67 / 67** ES modules returned `200`, passed `node --check`, had `0` missing named/default exports (`ISSUES=[]`), and `0` circular imports (`CYCLES: []`).
- All Vite pre-bundled dependencies (`node_modules/.vite/deps/*.js?v=2e2a182a`) returned `200 text/javascript`.

---

## 8. Browser Console & Network Results

Tested with real headless Chromium (`chrome-headless-shell` via CDP):

- **Direct dev server (`http://127.0.0.1:3000/`)**: `rootHtmlLen=51977`, `rootBg=rgb(8,14,26)`, `0` exceptions, `0` HTTP errors, `0` failed requests.
- **Nginx proxy (`http://127.0.0.1:8080/`, with `/_aistudio-iframe.js?v=b4dec409`)**:
  - Desktop `1280×800`: `w=1273, h=2391.03125, children=1, textLen=5217`, `0` exceptions, `0` console errors. Screenshot PNG verified (`1280×800`, `141,977` bytes).
  - **All 19 hash routes rendered with `0` exceptions, `0` console errors, and `0` ErrorBoundary trips**:
    - `#overview` (51977), `#signal-center` (83161), `#analysis-lab` (25839; only unauthenticated `POST /api/analysis/run` returned `401`), `#scanner` (30957), `#backtesting` (31495), `#telegram-scorecard` (85807), `#signal-audit` (74345), `#system-status` (74861), `#settings` (45396), `#discovery` (56058 on cold load with 6s wait), `#futures-universe` (27588), `#instrument-mapping` (61860), `#market-data` (51654), `#multi-exchange` (35044), `#watchlist` (25703), `#journal` (24902), `#paper-trading` (34267), `#performance` (87859), `#alerts` (41589).
  - **Blocked `localStorage` + `indexedDB` (`SecurityError`)**: `rootLen=51977`, `0` exceptions, `0` console errors.
  - **Corrupted `localStorage` (after fix + `restart_dev_server`)**: `rootLen=51974`, full sidebar and dashboard rendered, `0` exceptions, `0` console errors.
  - **Service Worker & Cache check**: `swRegs: []`, `cacheKeys: []`, `/sw.js` served `200 application/javascript; charset=utf-8`.
  - **Data-URI `<iframe>` check**: `accessible: false` (expected cross-origin/`null` origin restriction from `frame-ancestors 'self' https://aistudio.google.com ...`).

---

## 9. TypeScript Results

- Command: `npm run lint` (`tsc --noEmit`)
- Result: **PASS** (`0` errors)

---

## 10. Test Results

- Command: `npm test`
- Result: **PASS** (`238 / 238` passed, `0` failed, `133.9s`)

---

## 11. Production Build Results

- Command: `npm run build` (`vite build`)
- Result: **PASS** (`1737` modules transformed)
  - `dist/index.html` `4.78 kB`
  - `dist/assets/index-DglsWzb3.css` `65.24 kB`
  - `dist/assets/index-DfFYKkRr.js` `2,407.02 kB`
  - `dist/sw.js` and `dist/workbox-afac4cd2.js` generated
- Browser check against `npx vite preview --host 127.0.0.1 --port 4173 --strictPort`: `rootHtmlLen=48667`, `0` exceptions, `0` console errors, `0` HTTP errors, `0` failed requests.

---

## 12. Actual Preview Rendering Verification

- **Verified directly in real headless Chromium**:
  - Dev server (`http://127.0.0.1:3000/`): rendered cleanly (`rootHtmlLen=51977`).
  - Nginx proxy (`http://127.0.0.1:8080/`, including `/_aistudio-iframe.js`): rendered cleanly across desktop `1280×800` and all 19 routes, with blocked storage and corrupted storage.
  - Production bundle (`http://127.0.0.1:4173/`): rendered cleanly (`rootHtmlLen=48667`).
- **Not directly observable from inside the container**:
  - The authenticated Google AI Studio Preview pane in the user's browser (`DEV_URL` redirects `302` to `/__cookie_check.html`).
  - The `SHARED_URL` (`ais-pre-...`), which returns `404` because the app has not been published yet.

---

## 13. Remaining Limitations

1. **No `.git` directory in workspace**: Commits `59b065e0fb0f32d8048722163929611c5304fcb5` and `1f74981c33489af54f1f12ba5ed5fdc9bcfc487b` could not be inspected locally (`ls: cannot access '.git': No such file or directory`).
2. **External browser session not observable**: We cannot inspect the user's authenticated AI Studio iframe, browser DevTools console, third-party cookie state on `/__cookie_check.html`, or cached Service Worker state.
3. **If the Preview pane is still blank on your side**, please share these three details from your browser:
   - Exact URL open in the Preview pane / browser tab (confirm whether it is `ais-dev-...` or `ais-pre-...`).
   - First red error message in DevTools → Console (inside the preview iframe context).
   - Any failing request URL and HTTP status in DevTools → Network (filtered to `Doc`/`JS`/`Fetch`).
