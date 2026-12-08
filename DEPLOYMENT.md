# Vercel Production Deployment Guide

Lost & Found Detective deploys as a **single Vercel project** serving both the React + Vite frontend (`dist/`) and the Node.js Serverless API (`/api/*` via [api/index.ts](api/index.ts) and [vercel.json](vercel.json)) under one public origin.

## 1. Architecture Notes for Vercel

- **Single-URL routing**: [vercel.json](vercel.json) rewrites `/api/(.*)` to `/api/index` and all non-API routes to `/index.html` for client-side SPA routing.
- **Serverless API runtime**: [api/index.ts](api/index.ts) wraps `createApp()` from [server/src/app.ts](server/src/app.ts) (built to `server/dist/` during `buildCommand`), preserving every existing route:
  - `POST /api/auth/bootstrap`
  - `POST /api/reports`
  - `POST /api/reports/:id/images` (for images ≤ 3.5 MB)
  - `POST /api/reports/:id/images/sign` & `POST /api/reports/:id/images/finalize` (signed direct-to-Supabase upload for images > 3.5 MB up to 5 MiB, or automatic `413` fallback)
  - `GET /api/matches` & `POST /api/matches/:id/response`
  - `GET /api/verifications`, `GET /api/verifications/:id`, `POST /api/matches/:id/verification`, `POST /api/verifications/:id/answers`, `POST /api/verifications/:id/review`
  - `GET /api/health` (readiness/health check)
  - `GET /api/cron/match-scan` (Vercel Cron trigger protected by `CRON_SECRET`)
- **4.5 MB Vercel Payload Limit**: Vercel Serverless Functions enforce a 4.5 MB request body limit, while report images allow up to 5 MiB (`5,242,880` bytes). Images larger than 3.5 MB (`3,500,000` bytes) automatically use a three-step signed upload:
  1. `POST /api/reports/:id/images/sign` reserves a `pending` row in `report_images` and issues a single-use Supabase signed upload URL.
  2. The browser uploads bytes directly via `PUT` to Supabase Storage (no `SUPABASE_SECRET_KEY` exposed, and no change to `storage.objects` RLS policies).
  3. `POST /api/reports/:id/images/finalize` downloads the uploaded object server-side, verifies magic bytes and 24 MP pixel bounds, strips EXIF metadata with `sharp` (`@img/sharp-wasm32`), re-uploads the sanitized image, and marks the row `ready` (or marks `failed` and deletes invalid objects).
- **No persistent background timer**: On Vercel, `setInterval` matching is replaced by `/api/cron/match-scan` configured in [vercel.json](vercel.json) (`0 0 * * *` for Hobby compatibility; Pro plans may tighten to `* * * * *`).

---

## 2. Vercel Project Settings

Configure the Vercel project with **Root Directory** set to `.` (repository root). [vercel.json](vercel.json) provides the build settings:

- **Framework Preset**: `Vite` (or `Other` — `vercel.json` overrides commands cleanly)
- **Install Command**: `npm install && npm --prefix server install`
- **Build Command**: `npm --prefix server run build && npm run build`
- **Output Directory**: `dist`
- **Node.js Version**: `22.x`

---

## 3. Environment Variables

Configure these in **Vercel Project Settings → Environment Variables** (never commit `.env` or service account JSON files).

### Server-Only Variables (Do NOT prefix with `VITE_`)

| Variable | Required | Scope | Description |
|---|---|---|---|
| `FIREBASE_PROJECT_ID` | Yes | Production / Preview | Must match your Firebase project ID (e.g. `lost-found-detective`). |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Yes | Production / Preview | Full Firebase Admin service account JSON string (or base64-encoded JSON). Used via `cert()` instead of local ADC. |
| `SUPABASE_URL` | Yes | Production / Preview | Supabase project origin (`https://<ref>.supabase.co`). |
| `SUPABASE_SECRET_KEY` | Yes | Production / Preview | Supabase secret key (`sb_secret_...`). Never expose to the browser. |
| `GEMINI_API_KEY` | Yes (for AI) | Production / Preview | Google Gemini API key for Phase 6 matching and Phase 7 ownership verification. |
| `GEMINI_MODEL` | Optional | Production / Preview | Defaults to `gemini-3.8-flash`. |
| `ALLOWED_ORIGINS` | Recommended | Production / Preview | Comma-separated additional allowed origins (e.g. `https://app.example.com`). Vercel system URLs (`VERCEL_URL`, `VERCEL_BRANCH_URL`, `VERCEL_PROJECT_PRODUCTION_URL`) and same-host requests are allowed automatically. |
| `CRON_SECRET` | Yes (for Cron) | Production | Random secret bearer token used by Vercel Cron when calling `/api/cron/match-scan`. |

### Browser-Safe Variables (`VITE_*`)

| Variable | Required | Scope | Description |
|---|---|---|---|
| `VITE_FIREBASE_API_KEY` | Yes | All | Firebase Web App API key. |
| `VITE_FIREBASE_AUTH_DOMAIN` | Yes | All | Firebase Auth domain (`<project>.firebaseapp.com` or custom auth domain). |
| `VITE_FIREBASE_PROJECT_ID` | Yes | All | Firebase project ID (`lost-found-detective`). |
| `VITE_FIREBASE_APP_ID` | Yes | All | Firebase Web App ID. |
| `VITE_SUPABASE_URL` | Yes | All | Supabase project origin (`https://<ref>.supabase.co`). |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Yes | All | Supabase publishable key (`sb_publishable_...` or legacy `anon` JWT only). |

> Never set `AUTH_BACKEND_URL`, `SUPABASE_SECRET_KEY`, `GEMINI_API_KEY`, `FIREBASE_SERVICE_ACCOUNT_JSON`, or `CRON_SECRET` as `VITE_*` variables.

---

## 4. Dashboard & Database Checklist

1. **Supabase Migrations**: Ensure the migrations in `supabase/migrations/` are applied in order:
   - `20261208000100_database_foundation.sql`
   - `20261208000200_match_candidates.sql`
   - `20261208000300_ownership_verifications.sql`
   - `20261208000400_verification_projection_permission.sql`
   *(No new RLS or storage policy changes are required for signed direct uploads because the backend generates `service_role`-signed upload URLs and validates/sanitizes objects server-side.)*
2. **Supabase Private Bucket**: Verify `item-images` exists, is **private** (`public = false`), and has the 5 MiB (`5242880` byte) file limit.
3. **Supabase Third-Party Auth**: Verify Firebase Auth integration is enabled and targets your Firebase project ID (`lost-found-detective`).
4. **Firebase Console → Authentication → Settings → Authorized domains**: Add your Vercel production domain (e.g. `your-app.vercel.app`) and any custom domain so email/password and Google sign-in work in production.
5. **Firebase Service Account Key**: Generate a private key JSON in **Firebase Console → Project Settings → Service Accounts → Generate new private key**, store its contents in `FIREBASE_SERVICE_ACCOUNT_JSON` in Vercel, and delete any local download after verifying it is not inside the repository.

---

## 5. Post-Deployment Verification

1. Check `GET https://<your-domain>/api/health` and confirm HTTP `200` with `"ok": true` and all checks enabled.
2. Open `/` and deep links like `/matches` and `/recovery` directly in the browser to verify SPA fallback routing.
3. Sign in with a test account and confirm `POST /api/auth/bootstrap` returns `204` and reports load.
4. Submit a report with both a small image (< 3.5 MB) and a large valid image (3.5–5 MB) to verify both direct and signed direct-to-Supabase uploads succeed and `My reports` displays the photo.
5. Trigger `GET /api/cron/match-scan` with `Authorization: Bearer <CRON_SECRET>` and verify matching & Phase 7 ownership verification end-to-end.
