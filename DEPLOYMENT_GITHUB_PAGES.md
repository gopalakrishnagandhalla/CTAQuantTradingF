# GitHub Pages deployment

This repository is a full-stack application. GitHub Pages can host only the compiled static frontend from `dist/`. It does not run `server.ts`, Express API routes, background scan workers, persistent server storage, or the WebSocket service.

## Frontend deployment

The GitHub Actions workflow at `.github/workflows/deploy-pages.yml`:
1. Installs the locked dependencies with Bun.
2. Runs TypeScript validation and the test suite.
3. Builds the frontend with `GITHUB_PAGES=true`, which sets Vite's project-site base path to `/CTAQuantTradingF/`.
4. Deploys the `dist/` directory to GitHub Pages.

In repository settings, open **Settings → Pages → Build and deployment → Source** and select **GitHub Actions** if it is not already selected.

## Backend required for live features

The Pages site is a frontend deployment only. Live features that call `/api` or `/ws` require the Express backend to be hosted separately.

After deploying a secure HTTPS backend:
- Set the application's **API Base URL** in Settings to the backend API URL (for example, `https://your-backend.example/api`).
- Configure backend CORS to allow `https://gopalakrishnagandhalla.github.io`.
- Ensure the backend supports the app's authenticated WebSocket ticket endpoint and WebSocket path.
- Add `gopalakrishnagandhalla.github.io` to Firebase Authentication's authorized domains if Google sign-in is used on Pages.

Never put Gemini, Telegram bot, exchange, Firebase Admin, or other server-side secrets into frontend build variables or the public repository.

## Trading safety

The Pages deployment must not enable order execution. Keep `executionEnabled: false` and `signalApprovedDefault: false`.
