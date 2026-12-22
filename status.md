# Project status

_Last updated: 2026-12-22. Keep this file short: edit in place, drop lines that are no longer true._

## Where things stand
`origin/main` at `397ea2c`; local `main` is one commit ahead (sample documents, not pushed). Before it: `c4224b6` (Gnosis vault backend, merged from the `vault` branch); `397ea2c` (overdue fix) pushed on top, 2026-12-20: CI green, Cloudflare Workers build success, live firm and client bundles carry the new rule. Deploys: frontend via Cloudflare (auto-build on push), edge functions and migrations per `DEPLOY.md`.

## Recently shipped (newest first)
- Sample documents for audit portals (committed 2026-12-22, NOT pushed or deployed): The bookkeeping "งานส่งมอบ" surface, reused as a "ตัวอย่างเอกสาร" tab in audit portals (`once`/`phased`), switched on per phase. Firm: "+ เปิดแท็ปตัวอย่างเอกสารในเฟสนี้" under the header, then the "คำขอเอกสาร | ตัวอย่างเอกสาร" toggle and "ปิดแท็ปนี้ในเฟสนี้". Client: the tab shows only in a phase with it on; open/download plus comments, no acknowledge or revision request. Model: `deliverables.kind = 'sample'` (tied to the phase's `period_id`) + `periods.samples_enabled` (migration `20261222000000_sample_documents.sql`). The `portal` function's `hiddenFromClient()` gates the list, file URLs and comments on that flag, and refuses ack/revision on a sample. Samples are left out of the zip export. Files: the migration, `test/samples.test.js` (new), and edits in `lib/portalApi.js`, `pbc-portal.jsx`, `src/ClientPortal.jsx`, `src/clientI18n.js`, `src/firmPeriods.css`, `supabase/functions/portal/index.ts`, `test/portal-edge.test.js`; committed alone (folder-upload hunks left in the working tree). `npm run verify` 317/317 and vite build OK in a clean checkout of the commit (323 with the uncommitted folder-upload work). Not checked in a browser or against a real Supabase. **Deploy order:** the migration first (the new selects read `kind` / `samples_enabled` / `periods(samples_enabled)`), then the `portal` function, then the frontend.
- `397ea2c` Overdue rule (pushed 2026-12-20): "Overdue" only for an item still `outstanding` (client sent nothing) past its due date; submitted / review / returned / reopened always show their real status. One helper `isItemOverdue` in `lib/dateUtils.js` drives the firm list badge, client chip, dashboard counts, follow-ups and analytics aging. Not checked in the browser (needs a firm login).
- `56dbb72` Firm sign-out uses `scope: "local"`, so signing out on the web no longer kills the Gnosis desktop session. Verified in a clean checkout (`npm run verify` 162/162, vite build OK).
- `d0db9fe` Zip export is named `PBC_<company>_<phase>_<ทั้งหมด|เฉพาะที่ยังไม่ได้โหลด>.zip` (`lib/zipLayout.js`).
- `c418a68` Zip export: entry names capped under Windows Explorer's limit, de-duplicated; category folders numbered `01_…` and files by position in the category, matching the portal.
- `165ea12` Press-and-hold drag to reorder request items inside a category (`src/ReorderList.jsx`, `lib/reorder.js`, saves to `request_items.sort`; the client portal reads the same column).
- `e75015d` `window.prompt()` renames replaced by `RenameModal` (embedded browsers throw "prompt() is not supported").
- `c4759bd`/`b3806f9` "Add phase" no longer crashes when phases already exist (`nextPeriodEnd` got an Invalid Date).
- `a041d17` Long item titles wrap instead of overflowing the firm item list (`.nv-work` grid column is `minmax(0,1fr)`).

## Per-user "downloaded" state — pushed in `ed340de`; migration applied to production by deploy-backend (run green, 2026-12-15, `6c7469f`)
"ยังไม่ได้โหลด" used one shared column (`item_files.firm_downloaded_at`), so after staff A zipped everything, staff B's "only new" zip was empty. Now each firm user has own rows in `item_file_downloads` (migration `20261215000000_per_user_file_downloads.sql`, RLS = own rows only). Touched: `lib/portalApi.js` (`mapFile`, `markFilesDownloaded`, the three `item_files(*, item_file_downloads(downloaded_at))` selects, dashboard `unsavedFiles`), tests `test/firmapi-downloads.test.js` + a case in `test/portalapi.test.js`. `npm run verify` 173/173. `firm_downloaded_at` is still stamped (analytics first-view). No backfill: every user sees old files as "not downloaded" once.
- **Deploy order lesson:** the frontend went live before the migration and the firm item list showed "Could not find a relationship between item_files and item_file_downloads". The backend workflow had failed because `supabase db push` needs `--yes` in CI (fixed). A migration that a new select depends on must be live before the frontend push.
- Not tested against a real Supabase (embed + RLS + upsert); try with two firm accounts on one portal.
- `portalApi.js` and `test/portalapi.test.js` also hold the folder-upload hunks below, so stage only the download hunks when committing.

## In progress, NOT committed (don't lose, don't commit by accident)
Folder-upload feature, left in the working tree on purpose: `src/FolderUploadModal.jsx`, `src/folderUpload.js`, `supabase/migrations/20260923000000_item_file_folders.sql`, plus edits in `lib/portalApi.js`, `pbc-portal.jsx`, `src/ClientPortal.jsx`, `src/clientI18n.js`, `src/portal.css`, `supabase/functions/firmfiles/index.ts`, `supabase/functions/portal/index.ts`, `test/portalapi.test.js`. It was committed once by mistake and reverted in `4a6c533` because it is unfinished.

**Rule when committing other work:** those same files also hold unrelated edits, so stage only your own hunks (`git apply --cached` of selected hunks, or build the file from `HEAD` and `git update-index`). Then, before pushing, check the commit in a clean checkout: `npm run verify` and `VITE_SUPABASE_URL=https://x.supabase.co VITE_SUPABASE_ANON_KEY=x npx vite build`. A mis-placed hunk once broke lint on `main` (fixed in `c4759bd`).

## Not verified yet
- Drag-to-reorder was only unit-tested for the ordering logic; the gesture itself (long-press, auto-scroll, touch) has had only light manual testing.
- A real zip download from the live site.
- Audit portals never show bookkeeping deliverables (`kind = 'deliverable'`): `visibleDeliverables` shows only samples there, and the client shows "งานส่งมอบ" only for `monthly`.

## Gotchas learned
- Windows Explorer's zip viewer rejects the whole archive if any entry name is ≥ 260 UTF-8 bytes (Thai is 3 bytes/char). Keep entry paths ≤ 240 bytes.
- Never use `window.prompt`/`confirm` for new flows: embedded webviews (Electron, LINE) don't support them.
- Windows-generated `package-lock.json` can omit Linux native binaries and make the Cloudflare build fail silently; verify with `npx npm@10.9.2 ci && npm run build`.
- `npm run build` needs `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (`scripts/verify-env.mjs`).
- Other apps must not read files via Supabase Storage: files moved to R2 in `c8e49b1` (2026-07-05). Released Gnosis (≤ 0.4.1) still downloads portal files through `/storage/v1/object/sign/pbc/…`, so files uploaded since then fail to import there. Fixed and tested on Gnosis branch `portal-fix` (committed, not yet merged or released): it now calls `firmfiles` `download` and fetches the presigned R2 URL in Rust — keep that action's contract (`{action:"download", storage_path, filename}` → `{url}`, 403 when not a member) stable.
- Never call `supabase.auth.signOut()` without `{ scope: "local" }`: the default `global` scope also revokes the Gnosis desktop app's session for the same account (Gnosis then shows "JWT expired"). Fixed in `56dbb72`, guarded by `test/firmapi-signout.test.js`.
- Never store another app's objects in the `pbc` R2 bucket: the `purge` orphan sweep deletes every object without a row in `PATH_TABLES`. A Gnosis cloud-sync/vault feature needs its own bucket.
- Do not put client names, emails or credentials in this file.
