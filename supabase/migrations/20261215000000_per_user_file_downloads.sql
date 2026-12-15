-- =====================================================================
--  Per-user "I already downloaded this" state for client-uploaded files.
--
--  item_files.firm_downloaded_at is ONE timestamp per file, so when staff A
--  zipped everything, staff B's "only files not yet downloaded" zip found
--  nothing: B had never downloaded them, but the flag was A's. The flag now
--  lives here, one row per (file, firm user). RLS lets a user see and write
--  only their own rows, so a nested select
--      item_files(*, item_file_downloads(downloaded_at))
--  returns just the caller's own stamp and nothing about colleagues.
--
--  item_files.firm_downloaded_at stays: it still means "someone at the firm
--  opened this file" and feeds the analytics first_view queries.
--
--  No backfill on purpose: we cannot tell WHO downloaded the old files, and
--  guessing would hide files a colleague never saw. Existing files therefore
--  show as "not downloaded" once for each user; nothing can be missed.
--
--  Apply this BEFORE deploying the frontend that selects
--  item_file_downloads, otherwise the firm item list fails to load.
-- =====================================================================

create table if not exists item_file_downloads (
  file_id       uuid not null references item_files(id) on delete cascade,
  user_id       uuid not null references auth.users(id) on delete cascade,
  downloaded_at timestamptz not null default now(),
  primary key (file_id, user_id)
);
create index if not exists idx_file_downloads_user on item_file_downloads(user_id);

alter table item_file_downloads enable row level security;

-- Own rows only, and only for files in a portal I am a member of (so a
-- removed member cannot keep stamping files they can no longer see).
drop policy if exists own_file_downloads on item_file_downloads;
create policy own_file_downloads on item_file_downloads for all
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and file_id in (select f.id from item_files f where f.engagement_id in (select my_portals()))
  );
