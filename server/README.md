# Firebase claim bootstrap

`POST /api/auth/bootstrap` is the sole authoritative Firebase custom-claim writer while provisioning is active. No other backend, script, Admin SDK process, or manual operator may modify custom claims during that time.

Production must run a single backend instance while this endpoint performs claim writes. Keep only one process or worker serving the endpoint in that instance. During rollout or maintenance, stop or drain the old writer before enabling its replacement. The per-UID in-memory lock serializes calls only within that process.

Firebase replaces the entire custom-claims object and provides no atomic compare-and-swap. The endpoint preserves claims from the record it reads and returns HTTP 409 for a conflicting role without changing it. Independent writers can still race that read and write. If an operator must change claims, first stop and drain provisioning, then make the approved change before restarting it.

## Verification

Run the backend suite with `npm --prefix server test` and the frontend lifecycle suite with `npm run test:auth`. Both suites run without Firebase credentials.

For a separate approved manual verification, use an approved keyless Firebase Admin identity and dedicated Firebase test accounts. Start the backend and Vite, then verify that a fresh token receives `role: authenticated`, existing claims survive, and a repeated request succeeds without rewriting claims. Exercise the conflicting-role response with a test account whose role was prepared before enabling the writer. Check that invalid-signature, wrong-project, expired, revoked, and disabled-account tokens are rejected. Keep raw tokens and claim contents out of logs.

## Report submission

Run `npm --prefix server run dev` with `SUPABASE_URL` and a Supabase secret key in `SUPABASE_SECRET_KEY` in the ignored `server/.env` or the server process environment. Configure the browser separately with `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` for the same project. Keep the secret key in the server environment only. The target project needs the existing database foundation migration and Firebase integration.

The server verifies the Firebase token and its authenticated role before inserting the profile and the submitted report. The browser lists reports through the existing owner-only Data API policies and requests only approved summary columns.

## Private report photos

With the existing Phase 4 environment, run the backend and Vite. In **My reports**, open **Report photos** on a saved lost or found report and attach a JPEG, PNG or WebP image up to 5 MiB. The browser sends file bytes to the local API. The backend limits input to 24 megapixels, preserves camera orientation, scales the stored image to at most 2,400 pixels on its longest side, and removes source metadata. It writes to the private `item-images` bucket. The browser uses its Firebase ID token and the existing RLS policies to list and open ready photos.

For manual verification with approved test accounts:

1. Attach a photo to a lost report and a found report. Reload **My reports** and open the saved photos. Confirm each ready metadata row points to the exact `<report-id>/<image-id>` object and has the stored MIME type and size.
2. Repeat the upload request without a token and using a second account against the first account's report ID. Check for HTTP 401 and 404 respectively. Using the second account or an anonymous caller, request the first account's exact object through Storage and confirm no bytes are returned.
3. Try a mismatched MIME type and a file over 5 MiB. Confirm neither creates a ready row. In an authorized test environment, induce a Storage failure or finalization failure and confirm the UI does not show the failed photo, then retry with a valid file.

The upload and metadata transition use separate services. If cleanup or its acknowledgement fails, a pending or failed row can remain as a recovery pointer. For manual reconciliation, establish that the upload is no longer in flight, confirm the row's current status, and conditionally mark any abandoned pending row failed before removing the exact object's bytes through the Storage API. Preserve ready rows and their objects. Use the approved test environment for failure exercises.

## Potential matches

Apply `supabase/migrations/20261208000200_match_candidates.sql` after the database foundation in the intended environment. Set `GEMINI_API_KEY` in the ignored `server/.env`. `GEMINI_MODEL` is optional and defaults to `gemini-3.8-flash`. The API key belongs only in the server environment.

The server checks for new or changed submitted reports every 15 seconds. Ready photos also advance the evidence revision. Each scan reviews up to three candidates of the opposite type from the same category and region, with a found date within 30 days of the loss. Gemini receives item text with obvious contact strings redacted, coarse region, occurrence date, and at most one resized ready photo per report. Raw model output and private evidence stay out of the Matches responses. The displayed score ranks suggestions for user review.

Scans use database leases and retry failed work after two minutes. If the server restarts during a scan, an expired lease makes it eligible again. The unique lost/found pair and conditional updates protect existing responses. The worker runs while the Node backend is running. Configure Gemini and use dedicated test accounts for live verification. In the Matches page, verify that each account sees only its own candidates and that the other party's private details and photo are absent. Apply `supabase/tests/match_candidates.sql` only to a disposable test database after both migrations.

## Ownership verification

Apply `supabase/migrations/20261208000300_ownership_verifications.sql` and `supabase/migrations/20261208000400_verification_projection_permission.sql` in order after `20261208000200_match_candidates.sql`. Ownership verification reuses `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `GEMINI_API_KEY`, and optional `GEMINI_MODEL` (default `gemini-3.8-flash`) in `server/.env`.

When a potential match exists, only the lost-report owner (claimant) can initiate an ownership verification request (`POST /api/matches/:id/verification`). Gemini generates item-specific questions from the found-report owner's `private_identifying_details` and unseen item details. Expected answers, required tokens, and evaluation verdicts are stored only in `public.verification_challenges` (with no browser role privileges) and internal columns on `public.ownership_verifications`, and are never returned to clients.

Submitted answers (`POST /api/verifications/:id/answers`) are evaluated deterministically first, with Gemini acting strictly as an assistive evaluator; Gemini alone cannot approve ownership. Verifications transition across `pending`, `passed`, `failed`, `manual_review`, and `rejected`. Uncertain or partial claims enter `manual_review` so the found-report owner can approve (`passed`) or reject (`rejected`) them via `POST /api/verifications/:id/review`. Apply `supabase/tests/ownership_verifications.sql` only to a disposable test database after applying all migrations.
