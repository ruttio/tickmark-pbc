-- =====================================================================
--  Sample documents for audit portals (20261222000000).
--
--  WHY: in an audit the client sometimes answers a request with "we don't
--  have that document" and asks what it should look like. The firm needs to
--  send back an example (a confirmation letter, a stock count sheet, a
--  board-minute template). Bookkeeping portals already have a firm -> client
--  channel (deliverables); audit portals had none.
--
--  A sample is a deliverable with kind = 'sample'. Same tables, same files,
--  same R2 layout, same draft -> released flow and revision machinery, same
--  comment thread — so nothing in storage authorisation, the purge sweep or
--  the zip export has to learn a new table. Only the vocabulary differs.
--
--  Per phase: some audit phases need samples, most don't. The firm turns the
--  "ตัวอย่างเอกสาร" tab on for one phase with periods.samples_enabled. While
--  it is off the client sees no tab, and the portal function hides that
--  phase's samples and refuses their file URLs — the switch is a real gate,
--  not just a hidden button.
-- =====================================================================

alter table deliverables add column if not exists kind text not null default 'deliverable';
alter table deliverables drop constraint if exists deliverables_kind_check;
alter table deliverables add constraint deliverables_kind_check
  check (kind in ('deliverable', 'sample'));

-- Off by default: every existing period and every new one starts without the
-- tab. RLS on periods (portal_periods) already lets a member update it.
alter table periods add column if not exists samples_enabled boolean not null default false;
