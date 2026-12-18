-- =====================================================================
--  Gnosis vault (20261217000100) — merge_base / content_base on revisions.
--
--  Gnosis can now merge the work of two machines into a new revision.
--  The client says which revision the merge took the other side from, and
--  whether the revision's content does not continue from its parent, so
--  version history can label those rows.
--
--    • vault_revisions.merge_base bigint (null = not a merge revision).
--    • vault_revisions.content_base bigint (null = content continues from
--      parent_rev; 0 = built from nothing; N = built from revision N).
--    • vault_commit gets two last parameters p_merge_base and
--      p_content_base, both bigint default null. The 7-argument signature
--      is dropped first so no overload remains; app 0.5.0 calls with the
--      older named arguments still resolve through the defaults.
--    • The body is the 20261215000200 body unchanged (same guard, checks,
--      lock order devices -> heads, security definer, search_path) plus
--      three checks after the p_restored_from check, once the head row is
--      locked:
--        p_merge_base is null or 1 <= p_merge_base <= head,
--        p_merge_base and p_restored_from are not both set
--          (both raise 'vault_bad_merge_base'),
--        p_content_base is null or 0 <= p_content_base <= head
--          (else 'vault_bad_content_base').
--    • Grants for the new signature match the earlier files: revoke all
--      from public, anon, service_role; execute to authenticated only.
--    • Safe to re-run (if exists / if not exists / or replace).
--
--  The table grant (select to authenticated, RLS select-own) already covers
--  the new columns.
-- =====================================================================

alter table vault_revisions add column if not exists merge_base bigint;
alter table vault_revisions add column if not exists content_base bigint;

drop function if exists vault_commit(uuid, bigint, bigint, int, text, text, bigint);

-- Compare-and-swap commit. The revision object must already be uploaded to
-- p_pending (revs/pending-{uuid}.gnv). On success the head moves to
-- base+1, the revision row is inserted and this device gets the lease.
-- p_restored_from = the revision a restore copied (null for a normal commit).
-- p_merge_base = the revision a merge took the other side from (null = not a merge).
-- p_content_base = the revision the content continues from when it is not
--   parent_rev (null = continues from parent).
-- Returns {ok:true, rev} | {ok:false, head_rev}.
create or replace function vault_commit(
  p_device uuid, p_base_rev bigint, p_size bigint, p_min_reader int, p_app_version text, p_pending text,
  p_restored_from bigint default null, p_merge_base bigint default null, p_content_base bigint default null
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_uid uuid := auth.uid();
  v_revoked timestamptz;
  v_head bigint;
  v_rev bigint;
begin
  if auth.uid() is null or not exists (select 1 from profiles where id = auth.uid() and approved) then raise exception 'vault_not_allowed'; end if;

  -- Device row first, then the head row (same order as vault_revoke_device).
  select revoked_at into v_revoked
    from vault_devices where id = p_device and user_id = v_uid for no key update;
  if not found then raise exception 'vault_device_unknown'; end if;
  if v_revoked is not null then raise exception 'vault_device_revoked'; end if;

  if p_base_rev is null or p_base_rev < 0 then raise exception 'vault_bad_base_rev'; end if;
  if p_size is null or p_size < 0 then raise exception 'vault_bad_size'; end if;
  if p_min_reader is not null and p_min_reader < 1 then raise exception 'vault_bad_min_reader'; end if;
  if p_pending is null
     or p_pending !~ '^revs/pending-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.gnv$' then
    raise exception 'vault_bad_pending';
  end if;

  insert into vault_heads (user_id) values (v_uid) on conflict (user_id) do nothing;
  select head_rev into v_head
    from vault_heads where user_id = v_uid for update;

  if p_restored_from is not null and (p_restored_from < 1 or p_restored_from > v_head) then
    raise exception 'vault_bad_restored_from';
  end if;

  if p_merge_base is not null and (p_merge_base < 1 or p_merge_base > v_head) then
    raise exception 'vault_bad_merge_base';
  end if;
  if p_merge_base is not null and p_restored_from is not null then
    raise exception 'vault_bad_merge_base';
  end if;
  if p_content_base is not null and (p_content_base < 0 or p_content_base > v_head) then
    raise exception 'vault_bad_content_base';
  end if;

  if v_head <> p_base_rev then
    return jsonb_build_object('ok', false, 'head_rev', v_head);
  end if;

  -- Stable message for a reused pending uuid (uq_vault_revisions_pending is the backstop).
  if exists (select 1 from vault_revisions where user_id = v_uid and pending_path = p_pending) then
    raise exception 'vault_pending_reused';
  end if;

  v_rev := v_head + 1;
  insert into vault_revisions
    (user_id, rev, parent_rev, device_id, size, min_reader_format, app_version, pending_path, restored_from, merge_base, content_base)
  values
    (v_uid, v_rev, v_head, p_device, p_size, coalesce(p_min_reader, 1), left(p_app_version, 64), p_pending, p_restored_from, p_merge_base, p_content_base);

  update vault_heads
     set head_rev = v_rev, lease_device = p_device,
         lease_until = now() + interval '30 minutes', updated_at = now()
   where user_id = v_uid;

  update vault_devices set last_seen = now() where id = p_device and user_id = v_uid;

  return jsonb_build_object('ok', true, 'rev', v_rev);
end; $$;

-- ---------------------------------------------------------------------
--  Function grants: authenticated only (same as 20261215000100).
-- ---------------------------------------------------------------------
revoke all on function vault_commit(uuid, bigint, bigint, int, text, text, bigint, bigint, bigint) from public, anon, service_role;

grant execute on function vault_commit(uuid, bigint, bigint, int, text, text, bigint, bigint, bigint) to authenticated;
