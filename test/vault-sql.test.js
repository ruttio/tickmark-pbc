// Text checks for the vault migration (spec §5.4). The live behaviour (CAS,
// cross-user isolation, lease on server time, …) is exercised against a test
// project by scripts/vault-live-test.mjs; this file pins the security shape of
// the SQL so a later edit cannot silently weaken it.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const FILE = "supabase/migrations/20261215000100_vault.sql";
const path = resolve(process.cwd(), FILE);
const raw = existsSync(path) ? readFileSync(path, "utf8") : "";
// Drop `--` comments so prose in the header can't satisfy (or trip) a check.
const sql = raw.replace(/--[^\n]*/g, "");

const TABLES = ["vault_heads", "vault_revisions", "vault_devices", "vault_keys"];
const FUNCTIONS = [
  "vault_register_device",
  "vault_status",
  "vault_claim_lease",
  "vault_commit",
  "vault_release_lease",
  "vault_revoke_device",
  "vault_rename_device",
  "vault_delete_revisions",
  "vault_put_keys",
  "vault_wipe_rows",
  "vault_set_promoted",
];
const GUARD =
  /if\s+auth\.uid\(\)\s+is\s+null\s+or\s+not\s+exists\s*\(\s*select\s+1\s+from\s+profiles\s+where\s+id\s*=\s*auth\.uid\(\)\s+and\s+approved\s*\)\s+then\s+raise\s+exception\s+'vault_not_allowed'\s*;\s*end\s+if\s*;/i;

// name -> { args, header, body }
const fns = new Map();
for (const m of sql.matchAll(
  /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?(\w+)\s*\(([^)]*)\)([\s\S]*?)\bas\s+\$\$([\s\S]*?)\$\$\s*;/gi,
)) {
  fns.set(m[1], { args: m[2], header: m[3], body: m[4] });
}
const argTypes = (args) =>
  args
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean)
    .map((a) => a.split(/\s+/).slice(1).join(" "))
    .join(", ");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("vault migration file", () => {
  it("exists with the expected name", () => {
    expect(existsSync(path)).toBe(true);
  });

  it("creates all four tables", () => {
    for (const t of TABLES) expect(sql).toMatch(new RegExp(`create table if not exists ${t}\\s*\\(`, "i"));
  });

  it("enables row level security on all four tables", () => {
    for (const t of TABLES) expect(sql).toMatch(new RegExp(`alter table ${t}\\s+enable row level security`, "i"));
  });

  it("vault_revisions carries pending_path, min_reader_format and app_version", () => {
    const body = /create table if not exists vault_revisions\s*\(([\s\S]*?)\n\);/i.exec(sql)?.[1] || "";
    expect(body).toMatch(/pending_path\s+text/i);
    expect(body).toMatch(/min_reader_format\s+int\s+not null\s+default 1/i);
    expect(body).toMatch(/app_version\s+text/i);
    expect(body).toMatch(/primary key\s*\(\s*user_id\s*,\s*rev\s*\)/i);
  });
});

describe("policies and grants", () => {
  it("has only select policies on vault_* tables, scoped to the caller", () => {
    const policies = [...sql.matchAll(/create policy\s+\w+\s+on\s+(?:public\.)?(vault_\w+)([\s\S]*?);/gi)];
    expect(policies.map((p) => p[1]).sort()).toEqual([...TABLES].sort());
    for (const [, , rest] of policies) {
      expect(rest).toMatch(/for select/i);
      expect(rest).toMatch(/user_id\s*=\s*\(\s*select\s+auth\.uid\(\)\s*\)/i);
    }
    expect(sql).not.toMatch(/create policy[^;]*\bon\s+(?:public\.)?vault_\w+[^;]*\bfor\s+(insert|update|delete|all)\b/i);
  });

  it("grants authenticated select on each table and nothing to anon or service_role", () => {
    for (const t of TABLES) {
      expect(sql).toMatch(new RegExp(`grant select on (?:table )?${t} to authenticated;`, "i"));
      // Supabase default privileges grant ALL on new objects to anon, authenticated
      // AND service_role — all three must be revoked explicitly.
      expect(sql).toMatch(new RegExp(`revoke all on (?:table )?${t} from public, anon, authenticated, service_role;`, "i"));
    }
    expect(sql).not.toMatch(/grant[^;]*\bto\b[^;]*\b(anon|service_role|public)\b/i);
    expect(sql).not.toMatch(/grant\s+(insert|update|delete|all)[^;]*\bon\s+(?:table\s+)?vault_/i);
  });
});

describe("functions", () => {
  it("defines exactly the expected vault_* functions", () => {
    expect([...fns.keys()].filter((n) => n.startsWith("vault_")).sort()).toEqual([...FUNCTIONS].sort());
  });

  for (const name of FUNCTIONS) {
    describe(name, () => {
      it("is security definer with a fixed search_path", () => {
        const f = fns.get(name);
        expect(f).toBeTruthy();
        expect(f.header).toMatch(/security definer/i);
        expect(f.header).not.toMatch(/security invoker/i);
        expect(f.header).toMatch(/set search_path\s*=\s*public\s*,\s*pg_temp\s*$/i);
      });

      it("starts with the auth.uid() + approved guard", () => {
        const f = fns.get(name);
        expect(f).toBeTruthy();
        const begin = f.body.search(/\bbegin\b/i);
        expect(begin).toBeGreaterThanOrEqual(0);
        const afterBegin = f.body.slice(begin + 5).trimStart();
        expect(afterBegin).toMatch(new RegExp("^" + GUARD.source, "i"));
      });

      it("revokes execute from public, anon and service_role, grants it to authenticated", () => {
        const f = fns.get(name);
        expect(f).toBeTruthy();
        const sig = `${name}\\(${esc(argTypes(f.args))}\\)`;
        expect(sql).toMatch(new RegExp(`revoke all on function ${sig} from public, anon, service_role;`, "i"));
        expect(sql).toMatch(new RegExp(`grant execute on function ${sig} to authenticated;`, "i"));
      });
    });
  }

  it("never takes a user id from the caller", () => {
    for (const [name, f] of fns) if (name.startsWith("vault_")) expect(f.args).not.toMatch(/p_user/i);
  });

  it("vault_commit locks the head row (for update) and raises on a revoked device", () => {
    const body = fns.get("vault_commit")?.body || "";
    expect(body).toMatch(/from vault_heads\s+where user_id = v_uid\s+for update/i);
    expect(body).toMatch(/raise exception 'vault_device_revoked'/);
    expect(body).toMatch(/pending_path/);
  });

  // Same devices -> heads lock order as vault_revoke_device (no revoke race, no
  // deadlock). `for no key update`, not `for share`: two commits from one device
  // would deadlock upgrading a share lock for the last_seen update.
  for (const name of ["vault_commit", "vault_claim_lease"]) {
    it(`${name} locks the device row (for no key update) before the head row`, () => {
      const body = fns.get(name)?.body || "";
      const dev = body.search(/from vault_devices\s+where id = p_device and user_id = v_uid\s+for no key update/i);
      const head = body.search(/from vault_heads\s+where user_id = v_uid\s+for update/i);
      expect(dev).toBeGreaterThanOrEqual(0);
      expect(head).toBeGreaterThan(dev);
      expect(body).not.toMatch(/for share/i);
    });
  }

  it("vault_revoke_device takes the same devices -> heads order", () => {
    const body = fns.get("vault_revoke_device")?.body || "";
    const dev = body.search(/update vault_devices/i);
    const head = body.search(/update vault_heads/i);
    expect(dev).toBeGreaterThanOrEqual(0);
    expect(head).toBeGreaterThan(dev);
  });

  it("a pending path can be recorded by only one revision", () => {
    expect(sql).toMatch(
      /create unique index if not exists \w+\s+on vault_revisions\s*\(\s*user_id\s*,\s*pending_path\s*\)\s+where pending_path is not null;/i,
    );
    expect(fns.get("vault_commit")?.body || "").toMatch(/raise exception 'vault_pending_reused'/);
  });

  it("vault_claim_lease locks the head row and uses a 30-minute server-time lease", () => {
    const body = fns.get("vault_claim_lease")?.body || "";
    expect(body).toMatch(/for update/i);
    expect(body).toMatch(/now\(\)\s*\+\s*interval '30 minutes'/i);
  });

  it("vault_delete_revisions never deletes the head", () => {
    const body = fns.get("vault_delete_revisions")?.body || "";
    expect(body).toMatch(/for update/i);
    expect(body).toMatch(/rev\s*<>\s*v_head/i);
  });

  it("vault_wipe_rows deletes only the caller's rows from all four tables", () => {
    const body = fns.get("vault_wipe_rows")?.body || "";
    for (const t of TABLES) expect(body).toMatch(new RegExp(`delete from ${t} where user_id = v_uid`, "i"));
  });

  it("vault_wipe_rows deletes devices -> heads -> revisions -> keys (same lock order as commit/claim/revoke)", () => {
    const body = fns.get("vault_wipe_rows")?.body || "";
    const at = (t) => body.search(new RegExp(`delete from ${t}\\b`, "i"));
    const order = ["vault_devices", "vault_heads", "vault_revisions", "vault_keys"].map(at);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("vault_status reports every field the client reads", () => {
    const body = fns.get("vault_status")?.body || "";
    for (const k of [
      "head_rev", "head_device_name", "head_at", "head_min_reader", "lease_device",
      "lease_device_name", "lease_until", "server_now", "revoked", "has_keys",
    ]) expect(body).toContain(`'${k}'`);
  });

  it("every write is scoped to v_uid := auth.uid()", () => {
    for (const [name, f] of fns) {
      if (!name.startsWith("vault_")) continue;
      expect(f.body).toMatch(/v_uid\s+uuid\s*:=\s*auth\.uid\(\)|v_uid\s*:=\s*auth\.uid\(\)/i);
      for (const m of f.body.matchAll(/\b(update|delete from)\s+(vault_\w+)\b([\s\S]*?);/gi)) {
        expect(m[3], `${name}: ${m[1]} ${m[2]}`).toMatch(/user_id\s*=\s*v_uid/i);
      }
    }
  });
});

// ---------------------------------------------------------------------
// 20261215000200_vault_restored_from.sql — "กู้จาก #N" on revisions.
// vault_commit gains p_restored_from bigint default null; the 6-argument
// signature is dropped (no overload), the body is the original plus one
// range check, and the grants match the original file.
// ---------------------------------------------------------------------
const FILE2 = "supabase/migrations/20261215000200_vault_restored_from.sql";
const path2 = resolve(process.cwd(), FILE2);
const raw2 = existsSync(path2) ? readFileSync(path2, "utf8") : "";
const sql2 = raw2.replace(/--[^\n]*/g, "");
const fns2 = new Map();
for (const m of sql2.matchAll(
  /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?(\w+)\s*\(([^)]*)\)([\s\S]*?)\bas\s+\$\$([\s\S]*?)\$\$\s*;/gi,
)) {
  fns2.set(m[1], { args: m[2], header: m[3], body: m[4] });
}
const OLD_SIG = "vault_commit\\(uuid, bigint, bigint, int, text, text\\)";
const NEW_SIG = "vault_commit\\(uuid, bigint, bigint, int, text, text, bigint\\)";
const RANGE =
  /if\s+p_restored_from\s+is\s+not\s+null\s+and\s*\(\s*p_restored_from\s*<\s*1\s+or\s+p_restored_from\s*>\s*v_head\s*\)\s+then\s+raise\s+exception\s+'vault_bad_restored_from'\s*;\s*end\s+if\s*;/i;
const squash = (s) => s.replace(/\s+/g, " ").trim();

describe("vault restored_from migration", () => {
  it("exists with the expected name and leaves the first vault migration as the only one defining the tables", () => {
    expect(existsSync(path2)).toBe(true);
    expect(sql2).not.toMatch(/create table/i);
  });

  it("adds vault_revisions.restored_from bigint (re-runnable)", () => {
    expect(sql2).toMatch(/alter table vault_revisions add column if not exists restored_from bigint;/i);
  });

  it("drops the 6-argument vault_commit before creating the new one (no overload remains)", () => {
    const drop = sql2.search(new RegExp(`drop function if exists ${OLD_SIG};`, "i"));
    const create = sql2.search(/create\s+(?:or\s+replace\s+)?function\s+vault_commit\s*\(/i);
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(create).toBeGreaterThan(drop);
    expect([...fns2.keys()]).toEqual(["vault_commit"]);
  });

  it("vault_commit takes p_restored_from bigint default null as its last parameter", () => {
    const args = (fns2.get("vault_commit")?.args || "").split(",").map((a) => squash(a));
    expect(args).toHaveLength(7);
    expect(args[6]).toMatch(/^p_restored_from bigint default null$/i);
    // The first six are unchanged, so old 6-named-argument calls still resolve.
    const old = (fns.get("vault_commit")?.args || "").split(",").map((a) => squash(a));
    expect(args.slice(0, 6)).toEqual(old);
  });

  it("is security definer with a fixed search_path and the approved guard first", () => {
    const f = fns2.get("vault_commit");
    expect(f).toBeTruthy();
    expect(f.header).toMatch(/returns jsonb language plpgsql security definer/i);
    expect(f.header).not.toMatch(/security invoker/i);
    expect(f.header).toMatch(/set search_path\s*=\s*public\s*,\s*pg_temp\s*$/i);
    const begin = f.body.search(/\bbegin\b/i);
    expect(f.body.slice(begin + 5).trimStart()).toMatch(new RegExp("^" + GUARD.source, "i"));
  });

  it("validates p_restored_from (null or 1..head) after the head row is locked", () => {
    const body = fns2.get("vault_commit")?.body || "";
    const lock = body.search(/from vault_heads\s+where user_id = v_uid\s+for update/i);
    const check = body.search(RANGE);
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(lock);
  });

  it("stores p_restored_from in the new column", () => {
    const body = fns2.get("vault_commit")?.body || "";
    expect(body).toMatch(/insert into vault_revisions\s*\([^)]*\brestored_from\s*\)\s*values\s*\([^;]*\bp_restored_from\s*\)\s*;/i);
  });

  it("keeps the original body otherwise identical (checks, lock order, CAS, lease)", () => {
    const oldBody = fns.get("vault_commit")?.body || "";
    const newBody = (fns2.get("vault_commit")?.body || "")
      .replace(RANGE, "")
      .replace(/,\s*restored_from\s*\)/i, ")")
      .replace(/,\s*p_restored_from\s*\)/i, ")");
    expect(oldBody).not.toBe("");
    expect(squash(newBody)).toBe(squash(oldBody));
  });

  it("re-applies the original grants on the new signature and nothing wider", () => {
    expect(sql2).toMatch(new RegExp(`revoke all on function ${NEW_SIG} from public, anon, service_role;`, "i"));
    expect(sql2).toMatch(new RegExp(`grant execute on function ${NEW_SIG} to authenticated;`, "i"));
    // Same shape as the 6-argument grants in the first migration.
    expect(sql).toMatch(new RegExp(`revoke all on function ${OLD_SIG} from public, anon, service_role;`, "i"));
    expect(sql).toMatch(new RegExp(`grant execute on function ${OLD_SIG} to authenticated;`, "i"));
    expect(sql2).not.toMatch(/grant[^;]*\bto\b[^;]*\b(anon|service_role|public)\b/i);
    expect(sql2.match(/\bgrant\b/gi) || []).toHaveLength(1);
  });

  it("is safe to re-run", () => {
    expect(sql2).toMatch(/drop function if exists/i);
    expect(sql2).toMatch(/add column if not exists/i);
    expect(sql2).toMatch(/create or replace function vault_commit/i);
    expect(sql2).not.toMatch(/create function/i);
  });
});

// ---------------------------------------------------------------------
// 20261217000100_vault_merge.sql — merge_base / content_base on revisions.
// vault_commit gains p_merge_base and p_content_base (both default null);
// the 7-argument signature is dropped (no overload), the body is the
// 20261215000200 body plus three checks, grants match.
// ---------------------------------------------------------------------
const FILE3 = "supabase/migrations/20261217000100_vault_merge.sql";
const path3 = resolve(process.cwd(), FILE3);
const raw3 = existsSync(path3) ? readFileSync(path3, "utf8") : "";
const sql3 = raw3.replace(/--[^\n]*/g, "");
const fns3 = new Map();
for (const m of sql3.matchAll(
  /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?(\w+)\s*\(([^)]*)\)([\s\S]*?)\bas\s+\$\$([\s\S]*?)\$\$\s*;/gi,
)) {
  fns3.set(m[1], { args: m[2], header: m[3], body: m[4] });
}
const SIG7 = "vault_commit\\(uuid, bigint, bigint, int, text, text, bigint\\)";
const SIG9 = "vault_commit\\(uuid, bigint, bigint, int, text, text, bigint, bigint, bigint\\)";
const MERGE_RANGE =
  /if\s+p_merge_base\s+is\s+not\s+null\s+and\s*\(\s*p_merge_base\s*<\s*1\s+or\s+p_merge_base\s*>\s*v_head\s*\)\s+then\s+raise\s+exception\s+'vault_bad_merge_base'\s*;\s*end\s+if\s*;/i;
const MERGE_EXCL =
  /if\s+p_merge_base\s+is\s+not\s+null\s+and\s+p_restored_from\s+is\s+not\s+null\s+then\s+raise\s+exception\s+'vault_bad_merge_base'\s*;\s*end\s+if\s*;/i;
const CONTENT_RANGE =
  /if\s+p_content_base\s+is\s+not\s+null\s+and\s*\(\s*p_content_base\s*<\s*0\s+or\s+p_content_base\s*>\s*v_head\s*\)\s+then\s+raise\s+exception\s+'vault_bad_content_base'\s*;\s*end\s+if\s*;/i;

describe("vault merge migration", () => {
  it("exists and creates no tables or policies", () => {
    expect(existsSync(path3)).toBe(true);
    expect(sql3).not.toMatch(/create table/i);
    expect(sql3).not.toMatch(/create policy/i);
  });

  it("adds merge_base and content_base bigint columns (re-runnable)", () => {
    expect(sql3).toMatch(/alter table vault_revisions add column if not exists merge_base bigint;/i);
    expect(sql3).toMatch(/alter table vault_revisions add column if not exists content_base bigint;/i);
  });

  it("drops the 7-argument vault_commit before creating the new one (no overload remains)", () => {
    const drop = sql3.search(new RegExp(`drop function if exists ${SIG7};`, "i"));
    const create = sql3.search(/create\s+(?:or\s+replace\s+)?function\s+vault_commit\s*\(/i);
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(create).toBeGreaterThan(drop);
    expect([...fns3.keys()]).toEqual(["vault_commit"]);
  });

  it("takes p_merge_base and p_content_base bigint default null as parameters 8 and 9", () => {
    const args = (fns3.get("vault_commit")?.args || "").split(",").map((a) => squash(a));
    expect(args).toHaveLength(9);
    expect(args[7]).toMatch(/^p_merge_base bigint default null$/i);
    expect(args[8]).toMatch(/^p_content_base bigint default null$/i);
    const prev = (fns2.get("vault_commit")?.args || "").split(",").map((a) => squash(a));
    expect(args.slice(0, 7)).toEqual(prev);
  });

  it("is security definer with a fixed search_path and the approved guard first", () => {
    const f = fns3.get("vault_commit");
    expect(f).toBeTruthy();
    expect(f.header).toMatch(/returns jsonb language plpgsql security definer/i);
    expect(f.header).not.toMatch(/security invoker/i);
    expect(f.header).toMatch(/set search_path\s*=\s*public\s*,\s*pg_temp\s*$/i);
    const begin = f.body.search(/\bbegin\b/i);
    expect(f.body.slice(begin + 5).trimStart()).toMatch(new RegExp("^" + GUARD.source, "i"));
  });

  it("validates merge_base, the merge/restore exclusion and content_base after the restored_from check", () => {
    const body = fns3.get("vault_commit")?.body || "";
    const restored = body.search(RANGE);
    const mr = body.search(MERGE_RANGE);
    const ex = body.search(MERGE_EXCL);
    const cr = body.search(CONTENT_RANGE);
    expect(restored).toBeGreaterThanOrEqual(0);
    expect(mr).toBeGreaterThan(restored);
    expect(ex).toBeGreaterThan(restored);
    expect(cr).toBeGreaterThan(restored);
    // All checks sit before the CAS comparison.
    const cas = body.search(/if v_head <> p_base_rev/i);
    expect(Math.max(mr, ex, cr)).toBeLessThan(cas);
  });

  it("stores both values in the new columns", () => {
    const body = fns3.get("vault_commit")?.body || "";
    expect(body).toMatch(
      /insert into vault_revisions\s*\([^)]*\bmerge_base\s*,\s*content_base\s*\)\s*values\s*\([^;]*\bp_merge_base\s*,\s*p_content_base\s*\)\s*;/i,
    );
  });

  it("keeps the previous body otherwise identical (checks, lock order, CAS, lease)", () => {
    const prevBody = fns2.get("vault_commit")?.body || "";
    const newBody = (fns3.get("vault_commit")?.body || "")
      .replace(MERGE_RANGE, "")
      .replace(MERGE_EXCL, "")
      .replace(CONTENT_RANGE, "")
      .replace(/,\s*merge_base\s*,\s*content_base\s*\)/i, ")")
      .replace(/,\s*p_merge_base\s*,\s*p_content_base\s*\)/i, ")");
    expect(prevBody).not.toBe("");
    expect(squash(newBody)).toBe(squash(prevBody));
  });

  it("re-applies the original grants on the new signature and nothing wider", () => {
    expect(sql3).toMatch(new RegExp(`revoke all on function ${SIG9} from public, anon, service_role;`, "i"));
    expect(sql3).toMatch(new RegExp(`grant execute on function ${SIG9} to authenticated;`, "i"));
    expect(sql3).not.toMatch(/grant[^;]*\bto\b[^;]*\b(anon|service_role|public)\b/i);
    expect(sql3.match(/\bgrant\b/gi) || []).toHaveLength(1);
  });

  it("is safe to re-run", () => {
    expect(sql3).toMatch(/drop function if exists/i);
    expect(sql3).toMatch(/add column if not exists/i);
    expect(sql3).toMatch(/create or replace function vault_commit/i);
    expect(sql3).not.toMatch(/create function/i);
  });
});
