# Database foundation verification

The database and private `item-images` bucket use a **5 MiB (5,242,880 byte)** limit per image. The migration does not change bucket settings.

## What runs where

| Verification | Environment |
|---|---|
| Rollback-only application constraints, grants, and RLS | Disposable local Supabase database with the migration applied. The migration requires a private `item-images` bucket. |
| Actual file bytes, request routing, and Storage API permissions | Running local Supabase stack with its Storage API and object backend, then the hosted project after separate approval. Use real uploaded test files in each environment. |
| Hosted project binding, Firebase token acceptance, actual bucket configuration, and coexistence with deployed policies and delivery paths | Hosted Supabase project. Local roles and JWT claims cannot verify these settings. |

## Local SQL application-table test

After review, create a private local `item-images` bucket with the 5 MiB limit through local Studio or the Storage API. Use a disposable database with the migration applied and a Storage release that provides `storage.allow_only_operation(text)`. Connect with a role that can prepare fixtures and switch to `authenticated` and `anon`.

```sh
psql --dbname "$LOCAL_SUPABASE_DB_URL" --set ON_ERROR_STOP=1 --file supabase/tests/database_foundation.sql
```

The script uses synthetic Firebase claims and fixtures in `profiles`, `reports`, and `report_images`. The transaction rolls back. Use the separate API procedure below to test Storage object access.

| SQL check | Expected result |
|---|---|
| Record image size at the limit, then write 5,242,881 bytes | The limit is accepted and the larger value raises a check violation. |
| Read owner and cross-user profile, report, and ready image rows | Each UID sees only its own permitted rows. |
| Update an owner display name or a permitted field on an owned draft | Exactly one row changes. |
| Update another user's report or any submitted report | Zero rows change. |
| Select private details, change protected fields or status, insert or delete reports, or update image metadata as a browser role | Insufficient privilege. |
| Check the application tables as `anon` | No application table columns are readable. |

## Real Storage API verification

After approval, use a trusted test setup to upload real JPEG, PNG, or WebP files of 5 MiB or less through the Storage API. Create a ready image fixture owned by user A, another owned by user B, and pending and unregistered files for denial checks. Use fresh destination paths. Run the checks with regular caller credentials. Keep elevated setup credentials out of the browser and out of test output.

| Operation | Request to make | Expected API result |
|---|---|---|
| Authenticated owner download | As A, request A's ready object from `/storage/v1/object/authenticated/item-images/<path>`. Repeat for B's own object as B. | Success. Compare returned bytes with the uploaded file. |
| Anonymous download | Without a user token, request A's exact path through both the authenticated and public download routes. | Both requests return no object bytes. |
| Cross-user download | As B, request A's exact ready path. | Denied or reported as missing. No object bytes returned. |
| Non-ready or unmatched download | As A, request the real pending and unregistered files and a near-match path. | Denied or reported as missing. No object bytes returned. |
| Object listing | As A, list the prefix containing A's ready object. Repeat anonymously. | Denied or empty. No protected names or metadata returned. |
| Signed URL creation | As A, request a signed download URL for A's exact ready object. Repeat as B and anonymously. | No signed URL is returned. |
| Upload | As A, upload an otherwise valid image to an unused path in `item-images` without upsert. | Rejected. No destination object is created. |
| Overwrite | As A, attempt both an update and an upsert on A's ready object using different bytes. | Rejected. The original downloads with the original bytes. |
| Move | As A, try moving an object within `item-images`, out to a writable control bucket, and from that bucket into `item-images`. | The source remains in place and no destination object is created. |
| Copy | As A, try copying an object within `item-images`, out to a writable control bucket, and from that bucket into `item-images`. | No destination object is created. The source remains intact. |
| Delete | As A, request deletion of A's ready object. | The operation is denied or removes zero objects. An authorized owner download still returns the original bytes. |
| Unrelated bucket control | With an authorized control-bucket caller, repeat the operations that its existing policies allow. | Control-bucket behavior matches its pre-migration baseline. |

Verify results using object bytes and destination state, since some denied operations can appear as missing objects or empty results. Clean up registered fixtures and test files through the trusted setup path after the test.

## Hosted preflight

- Confirm that `item-images` exists and is private, with the existing 5 MiB limit and intended JPEG/PNG/WebP allowlist. Confirm Storage RLS and the hosted authenticated download operation. The migration makes no dashboard or bucket configuration changes.
- Confirm the Firebase third-party integration targets `lost-found-detective`. Verify issuer, audience, distinct subjects, and `role: authenticated` using fresh tokens from two test users. Test that a token from another Firebase project and one without the role cannot access application data. Keep tokens out of output. Use explicit approved report columns in Data API requests and verify an explicit request for private details fails.
- Review `storage.objects` and `storage.buckets` policies for name collisions, restrictive rules that could block the intended owner download, and role or operation assumptions. The new restrictive policies intersect existing permissive access for the covered roles and commands. Their bucket predicates leave unrelated buckets to their existing policies. Verify that behavior against a control bucket.
- Inventory privileged paths separately. Review existing signed download and upload URLs, service-role clients, roles with RLS bypass, security-definer RPCs, Edge Functions, S3 or other direct object access, and CDN or proxy routes. Browser RLS does not invalidate already issued signed URLs or govern access that bypasses these policies. Resolve any path that could expose or modify protected files before rollout.
