-- =====================================================================
--  Migration 20261224000000: a separate document list on a request item
--
--  Audit sampling requests put the title and every document wanted into one
--  long `description`, which clients found hard to read. The title stays in
--  `description`; the documents move to `doc_list` (one entry each, in order)
--  and `doc_scope` says what the list applies to ("ต่อ 1 รายการที่เลือก").
--  Both are optional: an empty list shows the item exactly as before.
-- =====================================================================
alter table request_items add column if not exists doc_list  text[] not null default '{}';
alter table request_items add column if not exists doc_scope text   not null default '';

-- open_period clones the previous month's items, so it must carry the new
-- columns too. Same signature and body as 20260815000000_audit_phases.sql.
create or replace function open_period(
  p_engagement uuid,
  p_period_key text,
  p_label      text,
  p_period_end date    default null,
  p_due_date   date    default null,
  p_clone_from uuid    default null,   -- null = clone the most recent period
  p_clone      boolean default true    -- false = start the period empty (phases)
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_src uuid; v_sort int;
begin
  if p_engagement not in (select my_portals()) then
    raise exception 'not a member of this portal';
  end if;
  -- A month key ('2026-07') or a zero-padded phase key ('phase-0003'). Both
  -- sort lexicographically the same way they sort chronologically/numerically.
  if coalesce(p_period_key, '') !~ '^\d{4}-\d{2}$'
     and coalesce(p_period_key, '') !~ '^phase-\d+$' then
    raise exception 'period_key must look like 2026-07 or phase-0003';
  end if;

  select coalesce(max(sort), -1) + 1 into v_sort from periods where engagement_id = p_engagement;

  insert into periods (engagement_id, period_key, label, period_end, due_date, sort)
  values (p_engagement, p_period_key, p_label, p_period_end, p_due_date, v_sort)
  returning id into v_id;

  -- Cloning the previous request list is right for a recurring month, wrong for
  -- a fresh audit phase (which requests a different, sample-driven set).
  if p_clone then
    v_src := p_clone_from;
    if v_src is null then
      select id into v_src from periods
       where engagement_id = p_engagement and id <> v_id
       order by period_key desc limit 1;
    end if;

    if v_src is not null then
      -- Guard against cloning across portals even if a bad id is passed in.
      if not exists (select 1 from periods where id = v_src and engagement_id = p_engagement) then
        raise exception 'source period is not in this portal';
      end if;
      insert into request_items (engagement_id, period_id, ref, category, description, doc_scope, doc_list, required, due_date, status, sort)
      select p_engagement, v_id, i.ref, i.category, i.description, i.doc_scope, i.doc_list, i.required, p_due_date, 'outstanding', i.sort
        from request_items i
       where i.period_id = v_src
         and i.archived_at is null
       order by i.sort;
    end if;
  end if;

  return v_id;
end $$;
