# Deploying Tickmark PBC portal (Cloudflare Pages)

The app is a **static Vite site** with two entries — `index.html` (firm) and
`client.html` (client) — talking to a separately deployed Supabase backend.
Hosting is just static files; there is no Node server to run.

```
www.tickmark-pbc.com  ──>  Cloudflare Pages (serves dist/)  ──>  Supabase
                                                                 (per environment)
```

---

## 1. Push the repo to GitHub

```bash
git add .
git commit -m "…"
git remote add origin https://github.com/<you>/tickmark-pbc.git
git branch -M main
git push -u origin main
```

`.gitignore` keeps `.env.local`, `node_modules`, and `dist` out of the repo.

## 2. Create the Cloudflare Pages project

1. Cloudflare dashboard → **Workers & Pages → Create → Pages → Connect to Git**
2. Pick the `tickmark-pbc` repo
3. Build settings:
   | Field | Value |
   |-------|-------|
   | Framework preset | **Vite** (or *None*) |
   | Build command | `npm run build` |
   | Build output directory | `dist` |
   | Node version | 18+ (set `NODE_VERSION=20` env var if needed) |
4. **Environment variables** (Settings → Environment variables → Production *and* Preview):
   ```
   VITE_SUPABASE_URL       = https://<project-ref>.supabase.co
   VITE_SUPABASE_ANON_KEY  = <anon public key>
   ```
   These are public (RLS-gated) and get inlined into the build by Vite. Use a
   staging Supabase project for Preview deployments; do not point previews at
   production.
5. **Save and Deploy.** You get a `*.pages.dev` URL. Both `/` (firm) and
   `/client.html?e=…` (client) work because it's a multi-page build.

> Every `git push` to `main` redeploys automatically; PRs get preview URLs.

## 3. Custom domain

1. Cloudflare Pages project → **Custom domains → Set up a domain**
2. Add **`www.tickmark-pbc.com`** (and `tickmark-pbc.com`, redirected to www).
3. If the domain's DNS is on Cloudflare, records are added automatically.
   Otherwise add the `CNAME` Cloudflare shows. SSL is issued automatically.

Cheapest path: buy the domain at **Cloudflare Registrar** (at-cost) so domain +
DNS + hosting all live in one dashboard.

## 4. Supabase backend deployment

Database changes live in `supabase/migrations/`, while Edge Function JWT rules
live in `supabase/config.toml`. The workflow `.github/workflows/deploy-backend.yml`
applies migrations first, deploys all functions second, then performs read-only
smoke tests.

Create a GitHub Environment named **`production`** with:

| Type | Name | Value |
|------|------|-------|
| Secret | `SUPABASE_ACCESS_TOKEN` | Supabase personal access token |
| Secret | `SUPABASE_PROJECT_ID` | Production project reference |
| Secret | `SUPABASE_DB_PASSWORD` | Production database password |
| Secret | `SUPABASE_ANON_KEY` | Production public anon key |
| Secret | `PURGE_SECRET` | Same value configured on the purge function |
| Variable | `SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| Variable | `SUPABASE_MIGRATIONS_BASELINED` | `true` only after baseline |

For the existing production project, complete
`supabase/BASELINE.md` before setting the baseline variable. The deployment
workflow intentionally fails before touching production until this is done.

The scheduled keep-alive and purge workflows use the same `SUPABASE_URL`,
`SUPABASE_ANON_KEY`, and `PURGE_SECRET` configuration rather than hardcoded
project credentials.

## 5. Supabase production hardening (do before real clients)

| Setting | Where | Why |
|---------|-------|-----|
| **Re-enable "Confirm email"** | Auth → Sign In / Providers → Email | we turned it off only for local testing |
| **Site URL** = `https://www.tickmark-pbc.com` | Auth → URL Configuration | confirmation / reset links point to prod |
| **Redirect URLs** add the prod domain | Auth → URL Configuration | OAuth/magic-link callbacks |
| **Custom SMTP** (Resend / SendGrid / SES) | Auth → SMTP | built-in email is rate-limited to a few/hour |
| **Pro plan** ($25/mo) | Billing | no pausing + daily backups (matters for client docs) |
| Tighten **CORS** to the prod origin | edit `supabase/functions/portal/index.ts` then redeploy | currently `*` |

### R2 bucket CORS is a *separate* allowlist — and it is not in this repo

Uploads do not go through the Edge Functions. The function only mints a
presigned URL; the browser then PUTs the bytes **straight to R2**, so that
request is governed by the **bucket's own CORS policy**, configured by hand in
Cloudflare → R2 → bucket `pbc` → Settings → CORS Policy. Nothing in this
repository can change it, and nothing here records what is in it.

Every origin that uploads must be listed there, including dev ones. The
symptom when an origin is missing is a bare **`Failed to fetch`** at the moment
of upload — no server error, no log line anywhere, because the browser blocks
the request before it is sent.

This is why `.claude/launch.json` pins the dev server to **5173**: that port is
in the bucket's allowlist. Moving the dev port (as commit `a748a6f` did, to
5199) silently breaks every upload until the new origin is added in Cloudflare.
Change the port only together with the bucket policy.

To lock CORS down later, change `Access-Control-Allow-Origin` in the functions
to `https://www.tickmark-pbc.com` and redeploy all functions:
```bash
supabase functions deploy --project-ref <project-ref>
```

## 6. Keep-alive (only needed while on the free plan)

`.github/workflows/keepalive.yml` pings the DB daily so a free-tier project never
pauses. It activates once the repo is on GitHub (Actions tab → enable). On Pro
this is unnecessary — Pro projects don't pause.

## 7. Vault (Gnosis sync)

The `vault` Edge Function and the `vault_*` tables (migrations
`20261215000100_vault.sql` and `20261215000200_vault_restored_from.sql`, which
ship together) back Gnosis's end-to-end-encrypted sync between a
user's own machines. Gnosis encrypts on the device; the bucket only ever holds
ciphertext plus `keys.json` (wrapped keys, safe if disclosed). It lives in its
**own bucket with its own token**, so a bug in one side can never read, write
or delete the other side's objects.

**The project owner deploys this by hand, after testing on the branch.**
Pushing to `main` runs `deploy-backend.yml`, which applies every migration and
deploys **every** function, `vault` included. So set the secrets (step 4)
before merging. Without them, `vault` answers `500 {"error":"not_configured"}`
and touches nothing.

1. **Create the bucket** `gnosis-vault` (Cloudflare → R2 → Create bucket). Leave
   public access and custom domains off. No CORS policy is needed: Gnosis
   talks to R2 from Rust, not from a browser.
2. **Create an API token for this bucket only.** In R2 → Manage R2 API Tokens
   → Create, choose permission **Object Read & Write** and apply it to
   **specific bucket `gnosis-vault`**. Copy the Access Key ID and the Secret
   Access Key.
3. **Limit the portal's token to bucket `pbc`.** If the token behind
   `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` is account-wide (Admin, or all
   buckets), create a new **Object Read & Write** token for **specific bucket
   `pbc`**. Update those two secrets, redeploy `portal`, `firmfiles` and
   `purge`, check an upload and a download, then delete the old token.
4. **Set the 3 vault secrets.** `R2_ACCOUNT_ID` is shared with the portal and
   is already set.
   ```bash
   supabase secrets set --project-ref <project-ref> \
     R2_VAULT_ACCESS_KEY_ID=<key id from step 2> \
     R2_VAULT_SECRET_ACCESS_KEY=<secret from step 2> \
     R2_VAULT_BUCKET=gnosis-vault
   ```
5. **Apply the migrations:** `supabase db push` (or `npm run db:push:dry`, then
   `npm run db:push`).
6. **Deploy the function:** `supabase functions deploy vault --project-ref <project-ref>`
   (`verify_jwt = true` comes from `supabase/config.toml`).
7. **Smoke test:** a POST to `/functions/v1/vault` without a JWT must return
   401. A signed-in user whose `profiles.approved` is false gets
   `403 {"error":"not_allowed"}`.

Gnosis builds with vault sync need all three vault migrations (20261215000100, 20261215000200, 20261217000100) on the target project before the Gnosis tag is pushed; 20261217000100 (merge_base/content_base) must be on production before any Gnosis release that can merge work from two machines.

**Rules (do not break):**
- `purge` and any orphan sweep must never touch a bucket other than `pbc`.
  They use the module-level exports of `_shared/r2.ts`, which are bound to
  `R2_BUCKET` / `R2_ACCESS_KEY_ID`. Never point them at `gnosis-vault` and
  never give them `R2_VAULT_*`. Gnosis cleans up its own vault objects through
  the `vault` function's `delete`.
- `vault/index.ts` builds its client with `makeR2(...)` from `R2_VAULT_*` only.
  It imports `makeR2` from `_shared/r2-core.ts`, which reads no env at load.
  It never imports `_shared/r2.ts`, because that module builds the pbc client
  when it loads. It also never names the `pbc` bucket or the pbc secrets. So
  the `vault` function needs only `R2_ACCOUNT_ID` + `R2_VAULT_*`: a project
  that runs only the vault, such as a test project, does not need the
  portal's `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`.
  `test/r2-isolation.test.js` checks both directions, and `npm run verify`
  runs it.
- Every vault table and function is revoked from `anon` **and** `service_role`.
  The function calls them with the caller's JWT. Do not switch it to the
  service-role client: the calls would fail, and with no user every
  `auth.uid()` check would break.

### 7a. A separate test project for the vault (lessons from the test setup)

Live tests run against their **own** Supabase project and their **own** R2
bucket, never the production project, `pbc` or `gnosis-vault`. Every test
script refuses to run when its URL contains the production project ref.

1. **API grants on a new project.** Production relies on Supabase's default
   privileges (the older migrations contain no `grant` statements). A project
   created with **"Grant API access to new tables automatically" turned off**
   has none of them, so PostgREST answers `permission denied` / 403 (for
   example on a `profiles` update). Fix it in the SQL editor of the **test**
   project, ideally before `supabase db push`:
   ```sql
   -- Supabase's standard API grants (what the "automatically" option sets up)
   grant usage on schema public to anon, authenticated, service_role;
   grant all on all tables    in schema public to anon, authenticated, service_role;
   grant all on all routines  in schema public to anon, authenticated, service_role;
   grant all on all sequences in schema public to anon, authenticated, service_role;
   alter default privileges for role postgres in schema public grant all on tables    to anon, authenticated, service_role;
   alter default privileges for role postgres in schema public grant all on routines  to anon, authenticated, service_role;
   alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
   ```
   If the migrations were already pushed, the `grant all on all …` lines also
   re-open the vault tables and functions. **Re-apply the vault revokes right
   after** (same effect as the grant blocks in `20261215000100_vault.sql`):
   ```sql
   revoke all on table vault_heads, vault_revisions, vault_devices, vault_keys
     from public, anon, authenticated, service_role;
   grant select on table vault_heads, vault_revisions, vault_devices, vault_keys to authenticated;
   do $$
   declare f regprocedure;
   begin
     for f in select p.oid::regprocedure from pg_proc p
                join pg_namespace n on n.oid = p.pronamespace
               where n.nspname = 'public' and p.proname like 'vault\_%'
     loop
       execute format('revoke all on function %s from public, anon, service_role', f);
       execute format('grant execute on function %s to authenticated', f);
     end loop;
   end $$;
   ```
   Check: the first query must list only `authenticated | SELECT` for the four
   tables; the second must return no rows.
   ```sql
   select table_name, grantee, privilege_type from information_schema.role_table_grants
    where table_schema = 'public' and table_name like 'vault\_%'
      and grantee in ('anon', 'authenticated', 'service_role') order by 1, 2, 3;
   select routine_name, grantee from information_schema.routine_privileges
    where routine_schema = 'public' and routine_name like 'vault\_%'
      and grantee in ('PUBLIC', 'anon', 'service_role');
   ```
2. **A separate bucket and a token scoped to it.** Create a bucket such as
   `gnosis-vault-test` (public access off, no CORS). Create an R2 API token
   with **Object Read & Write** on **that bucket only**. Never give the test
   project the production vault token or the portal's `pbc` token.
3. **The R2 secret names.** The `vault` function reads exactly four:
   `R2_ACCOUNT_ID`, `R2_VAULT_ACCESS_KEY_ID`, `R2_VAULT_SECRET_ACCESS_KEY` and
   `R2_VAULT_BUCKET` (on the test project: `gnosis-vault-test`). A project
   that runs only the vault needs nothing else. Set them from a temporary env
   file (`supabase secrets set --project-ref <test-ref> --env-file <file>`,
   then delete the file) so no secret lands in shell history. Afterwards run
   `supabase secrets list --project-ref <test-ref>`: the digests of the three
   R2 values must all differ. During the test setup a script bug once stored
   the account id in all three, and every R2 request then failed.
4. **Test users.** Two approved users (`profiles.approved = true`) and one
   signed-up user who is **not** approved. Their logins, with the test
   project's URL and anon key, go into `.env.vault-test` in the repo root
   (git-ignored; never commit it): `VAULT_TEST_SB_URL`, `VAULT_TEST_SB_ANON`,
   `VAULT_TEST_USER_A`/`_PASS_A`, `VAULT_TEST_USER_B`/`_PASS_B`,
   `VAULT_TEST_USER_C`/`_PASS_C`.
5. **Run the live tests.** `npm run test:vault-live` checks the SQL layer, the
   `vault` function and the R2 bucket (presign, PUT/GET round trip, list,
   cross-user isolation, path guards, delete, wipe). Gnosis's
   `npm run test:vault-e2e` runs two app instances against the same project.
   Both wipe the test users' vault data when they finish.

---

### Notes
- **No SSR / API routes** — pure static, so Cloudflare Pages' free tier (commercial
  use allowed, unlimited bandwidth) fits well.
- The Supabase **Edge Function** is deployed separately via the Supabase CLI, *not*
  by Cloudflare — Cloudflare only serves the frontend.
