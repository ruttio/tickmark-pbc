// Live checks of the vault migration (20261215000100_vault.sql), the `vault`
// Edge Function and its R2 bucket, against the TEST Supabase project only —
// never the production project. The Edge/R2 cases (edge-*) need the function
// deployed to the test project with its R2_VAULT_* secrets set (DEPLOY.md §7).
//
//   npm run test:vault-live      (reads .env.vault-test if present)
//
// Needs: VAULT_TEST_SB_URL, VAULT_TEST_SB_ANON,
//        VAULT_TEST_USER_A / VAULT_TEST_PASS_A, VAULT_TEST_USER_B / VAULT_TEST_PASS_B
//        (both approved profiles). Optional: VAULT_TEST_USER_C / VAULT_TEST_PASS_C
//        = a signed-up but NOT approved profile, for the unapproved-blocked case.
// Without them the script prints "skipped" and exits 0 so `npm run verify` and
// CI stay green.
//
// WARNING: it calls vault_wipe_rows() for users A and B before and after the run,
// and the Edge `wipe` action (R2 objects + rows) for user B.
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const env = process.env;
const REQUIRED = [
  "VAULT_TEST_SB_URL", "VAULT_TEST_SB_ANON",
  "VAULT_TEST_USER_A", "VAULT_TEST_PASS_A", "VAULT_TEST_USER_B", "VAULT_TEST_PASS_B",
];
const missing = REQUIRED.filter((k) => !env[k]);
if (missing.length) {
  console.log(`vault-live-test skipped: no .env.vault-test (missing ${missing.join(", ")})`);
  process.exit(0);
}
if (/pmekiinkzfpmrzikmhmo/.test(env.VAULT_TEST_SB_URL)) {
  console.error("vault-live-test refuses to run against the production project");
  process.exit(1);
}

const client = () =>
  createClient(env.VAULT_TEST_SB_URL, env.VAULT_TEST_SB_ANON, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

async function signIn(email, password) {
  const sb = client();
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`sign-in failed for a test user: ${error.message}`);
  return { sb, uid: data.user.id, jwt: data.session.access_token };
}

// The `vault` Edge Function, called the way Gnosis calls it (user JWT).
async function edge(jwt, body) {
  const r = await fetch(`${env.VAULT_TEST_SB_URL}/functions/v1/vault`, {
    method: "POST",
    headers: { apikey: env.VAULT_TEST_SB_ANON, Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([name, true]);
    console.log(`  ok   ${name}`);
  } catch (e) {
    results.push([name, false]);
    console.log(`  FAIL ${name}: ${e.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
async function rpc(sb, name, args) {
  const { data, error } = await sb.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}
async function rpcError(sb, name, args) {
  const { error } = await sb.rpc(name, args);
  return error?.message || "";
}
const pending = () => `revs/pending-${randomUUID()}.gnv`;
const commit = (sb, device, base) =>
  sb.rpc("vault_commit", {
    p_device: device, p_base_rev: base, p_size: 123, p_min_reader: 1,
    p_app_version: "live-test", p_pending: pending(),
  });

const A = await signIn(env.VAULT_TEST_USER_A, env.VAULT_TEST_PASS_A);
const B = await signIn(env.VAULT_TEST_USER_B, env.VAULT_TEST_PASS_B);
const dA1 = randomUUID();
const dA2 = randomUUID();
const dB = randomUUID();

console.log("vault-live-test");
// Leftovers from an interrupted run: R2 objects + rows via the Edge wipe (best
// effort — it needs the function deployed), then the rows again via RPC.
await edge(A.jwt, { action: "wipe", confirm: "WIPE" }).catch(() => null);
await edge(B.jwt, { action: "wipe", confirm: "WIPE" }).catch(() => null);
await rpc(A.sb, "vault_wipe_rows", {});
await rpc(B.sb, "vault_wipe_rows", {});

await check("register-devices", async () => {
  const r1 = await rpc(A.sb, "vault_register_device", { p_device: dA1, p_name: "A one" });
  const r2 = await rpc(A.sb, "vault_register_device", { p_device: dA2, p_name: "A two" });
  const rb = await rpc(B.sb, "vault_register_device", { p_device: dB, p_name: "B" });
  assert(r1.revoked === false && r2.revoked === false && rb.revoked === false, "fresh devices must not be revoked");
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.head_rev === 0 && s.registered === true && s.revoked === false && s.has_keys === false, `bad empty status ${JSON.stringify(s)}`);
});

let head = 0;
await check("cas-one-wins", async () => {
  const [x, y] = await Promise.all([commit(A.sb, dA1, 0), commit(A.sb, dA1, 0)]);
  if (x.error || y.error) throw new Error(x.error?.message || y.error?.message);
  const oks = [x.data, y.data].filter((r) => r.ok === true);
  const fails = [x.data, y.data].filter((r) => r.ok === false);
  assert(oks.length === 1 && fails.length === 1, `expected one winner, got ${JSON.stringify([x.data, y.data])}`);
  assert(oks[0].rev === 1 && fails[0].head_rev === 1, "winner must be rev 1, loser must see head 1");
  head = 1;
  const s = await rpc(A.sb, "vault_status", { p_device: dA2 });
  assert(s.head_rev === 1 && s.head_device_name === "A one" && s.head_min_reader === 1 && s.head_at, `bad head status ${JSON.stringify(s)}`);
  const { data: revs } = await A.sb.from("vault_revisions").select("rev,pending_path,app_version").eq("rev", 1);
  assert(revs?.length === 1 && /^revs\/pending-/.test(revs[0].pending_path), "rev 1 must record its pending path");
});

await check("pending-reuse-rejected", async () => {
  const { data } = await A.sb.from("vault_revisions").select("pending_path").eq("rev", 1);
  const reused = data?.[0]?.pending_path;
  assert(reused, "rev 1 has no pending_path to reuse");
  const msg = await rpcError(A.sb, "vault_commit", {
    p_device: dA1, p_base_rev: head, p_size: 1, p_min_reader: 1, p_app_version: "x", p_pending: reused,
  });
  assert(msg.includes("vault_pending_reused"), `expected vault_pending_reused, got "${msg}"`);
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.head_rev === head, "a rejected commit must not move the head");
});

await check("set-promoted", async () => {
  assert((await rpc(A.sb, "vault_set_promoted", { p_rev: 1 })) === true, "first promote must clear pending_path");
  assert((await rpc(A.sb, "vault_set_promoted", { p_rev: 1 })) === false, "second promote is a no-op");
  const { data } = await A.sb.from("vault_revisions").select("pending_path").eq("rev", 1);
  assert(data?.[0]?.pending_path === null, "pending_path must be null after promote");
});

await check("bad-pending-rejected", async () => {
  const msg = await rpcError(A.sb, "vault_commit", {
    p_device: dA1, p_base_rev: head, p_size: 1, p_min_reader: 1, p_app_version: "x", p_pending: "revs/000000000002.gnv",
  });
  assert(msg.includes("vault_bad_pending"), `expected vault_bad_pending, got "${msg}"`);
});

await check("cross-user-blind", async () => {
  for (const t of ["vault_heads", "vault_revisions", "vault_devices", "vault_keys"]) {
    const { data, error } = await B.sb.from(t).select("*");
    if (error) throw new Error(`${t}: ${error.message}`);
    assert(!data.some((r) => r.user_id === A.uid), `B can see A's rows in ${t}`);
  }
  await B.sb.rpc("vault_revoke_device", { p_device: dA1 });
  await B.sb.rpc("vault_release_lease", { p_device: dA1 });
  await B.sb.rpc("vault_rename_device", { p_device: dA1, p_name: "hijacked" });
  // (B deleting A's non-head revisions is checked in head-not-deletable, once rev 1 is no longer head.)
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.revoked === false && s.head_rev === head && s.lease_device === dA1 && s.head_device_name === "A one", `B affected A: ${JSON.stringify(s)}`);
  const conflict = await rpcError(B.sb, "vault_register_device", { p_device: dA1, p_name: "squat" });
  assert(conflict.includes("vault_device_conflict"), `B registering A's device id: "${conflict}"`);
  const unknown = await rpcError(B.sb, "vault_commit", {
    p_device: dA1, p_base_rev: 0, p_size: 1, p_min_reader: 1, p_app_version: "x", p_pending: pending(),
  });
  assert(unknown.includes("vault_device_unknown"), `B committing with A's device: "${unknown}"`);
});

await check("no-direct-write", async () => {
  const u = await A.sb.from("vault_devices").update({ revoked_at: null, name: "direct" }).eq("id", dA1).select();
  assert(u.error || (u.data || []).length === 0, "direct update of vault_devices succeeded");
  const d = await A.sb.from("vault_revisions").delete().eq("rev", 1).select();
  assert(d.error || (d.data || []).length === 0, "direct delete of vault_revisions succeeded");
  const i = await A.sb.from("vault_heads").insert({ user_id: B.uid, head_rev: 99 }).select();
  assert(i.error || (i.data || []).length === 0, "direct insert into vault_heads succeeded");
  const k = await A.sb.from("vault_keys").upsert({ user_id: A.uid, key_id: "x", keys_json: {} }).select();
  assert(k.error || (k.data || []).length === 0, "direct upsert into vault_keys succeeded");
  const { data } = await A.sb.from("vault_revisions").select("rev").eq("rev", 1);
  assert(data?.length === 1, "rev 1 disappeared");
});

await check("anon-blocked", async () => {
  const anon = client();
  const r = await anon.rpc("vault_status", { p_device: dA1 });
  assert(r.error, "anon could call vault_status");
  const s = await anon.from("vault_heads").select("*");
  assert(s.error || (s.data || []).length === 0, "anon could read vault_heads");
});

await check("lease-server-time", async () => {
  await rpc(A.sb, "vault_release_lease", { p_device: dA1 });
  const c1 = await rpc(A.sb, "vault_claim_lease", { p_device: dA1, p_force: false });
  assert(c1.ok === true && c1.lease_device === dA1 && c1.lease_device_name === "A one", `d1 claim: ${JSON.stringify(c1)}`);
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  const mins = (Date.parse(s.lease_until) - Date.parse(s.server_now)) / 60000;
  assert(mins > 29 && mins <= 30.01, `lease should be ~30 min of server time, got ${mins}`);
  const c2 = await rpc(A.sb, "vault_claim_lease", { p_device: dA2, p_force: false });
  assert(c2.ok === false && c2.lease_device === dA1, `d2 non-force claim: ${JSON.stringify(c2)}`);
  const c3 = await rpc(A.sb, "vault_claim_lease", { p_device: dA2, p_force: true });
  assert(c3.ok === true && c3.lease_device === dA2, `d2 force claim: ${JSON.stringify(c3)}`);
});

await check("revoked-cannot-commit", async () => {
  await rpc(A.sb, "vault_revoke_device", { p_device: dA2 });
  const s = await rpc(A.sb, "vault_status", { p_device: dA2 });
  assert(s.revoked === true && s.lease_device === null, `revoke must flag + drop lease: ${JSON.stringify(s)}`);
  const { error } = await commit(A.sb, dA2, head);
  assert(error?.message?.includes("vault_device_revoked"), `got "${error?.message}"`);
  const again = await rpc(A.sb, "vault_register_device", { p_device: dA2, p_name: "A two" });
  assert(again.revoked === true, "re-register must not un-revoke");
});

await check("head-not-deletable", async () => {
  const n0 = await rpc(A.sb, "vault_delete_revisions", { p_revs: [head] });
  assert(n0 === 0, `deleting head returned ${n0}`);
  const { data } = await commit(A.sb, dA1, head);
  assert(data?.ok === true && data.rev === head + 1, `second commit: ${JSON.stringify(data)}`);
  head = data.rev;
  // Cross-user: rev 1 is now NOT A's head, so only user scoping protects it.
  const nb = await rpc(B.sb, "vault_delete_revisions", { p_revs: [1, head] });
  assert(nb === 0, `B deleted ${nb} revisions`);
  const pb = await rpc(B.sb, "vault_set_promoted", { p_rev: head });
  assert(pb === false, "B's vault_set_promoted reported a change");
  const { data: still } = await A.sb.from("vault_revisions").select("rev,pending_path").order("rev");
  assert(still?.length === 2 && still[0].rev === 1, `B's delete touched A's revisions: ${JSON.stringify(still)}`);
  assert(still[1].pending_path, "B's vault_set_promoted cleared A's pending_path");
  const n1 = await rpc(A.sb, "vault_delete_revisions", { p_revs: [1, head] });
  assert(n1 === 1, `expected only the old rev deleted, got ${n1}`);
});

// 20261215000200_vault_restored_from.sql : vault_commit(…, p_restored_from bigint default null)
await check("restored-from-stored", async () => {
  const { data, error } = await A.sb.rpc("vault_commit", {
    p_device: dA1, p_base_rev: head, p_size: 1, p_min_reader: 1, p_app_version: "live-test", p_pending: pending(),
    p_restored_from: head,
  });
  if (error) throw new Error(error.message);
  assert(data?.ok === true && data.rev === head + 1, `restore commit: ${JSON.stringify(data)}`);
  const from = head;
  head = data.rev;
  const { data: rows } = await A.sb.from("vault_revisions").select("rev,parent_rev,restored_from").eq("rev", head);
  assert(rows?.length === 1 && rows[0].restored_from === from && rows[0].parent_rev === from, `restored_from not stored: ${JSON.stringify(rows)}`);
});

await check("restored-from-out-of-range", async () => {
  for (const bad of [0, -1, head + 1]) {
    const msg = await rpcError(A.sb, "vault_commit", {
      p_device: dA1, p_base_rev: head, p_size: 1, p_min_reader: 1, p_app_version: "x", p_pending: pending(),
      p_restored_from: bad,
    });
    assert(msg.includes("vault_bad_restored_from"), `p_restored_from ${bad}: expected vault_bad_restored_from, got "${msg}"`);
  }
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.head_rev === head, "a rejected restore commit must not move the head");
});

await check("six-arg-commit-still-works", async () => {
  // The exact call older Gnosis builds make (6 named arguments). With a
  // leftover 6-argument overload PostgREST would fail to choose (PGRST203).
  const { data, error } = await commit(A.sb, dA1, head);
  if (error) throw new Error(`6-arg vault_commit: ${error.message}`);
  assert(data?.ok === true && data.rev === head + 1, `6-arg commit: ${JSON.stringify(data)}`);
  head = data.rev;
  const { data: rows } = await A.sb.from("vault_revisions").select("restored_from").eq("rev", head);
  assert(rows?.length === 1 && rows[0].restored_from === null, `normal commit must store null: ${JSON.stringify(rows)}`);
});

// 20261217000100_vault_merge.sql : vault_commit(…, p_merge_base, p_content_base)
await check("commit-old-args", async () => {
  // The exact 6 named arguments app 0.5.0 sends: both new columns stay null.
  const { data, error } = await commit(A.sb, dA1, head);
  if (error) throw new Error(`old-args vault_commit: ${error.message}`);
  assert(data?.ok === true && data.rev === head + 1, `old-args commit: ${JSON.stringify(data)}`);
  head = data.rev;
  const { data: rows } = await A.sb.from("vault_revisions").select("merge_base,content_base").eq("rev", head);
  assert(rows?.length === 1 && rows[0].merge_base === null && rows[0].content_base === null, `new columns must be null: ${JSON.stringify(rows)}`);
});

await check("merge-base-recorded", async () => {
  const args = (extra) => ({
    p_device: dA1, p_base_rev: head, p_size: 1, p_min_reader: 1, p_app_version: "live-test", p_pending: pending(), ...extra,
  });
  const { data, error } = await A.sb.rpc("vault_commit", args({ p_merge_base: head - 1 }));
  if (error) throw new Error(error.message);
  assert(data?.ok === true && data.rev === head + 1, `merge commit: ${JSON.stringify(data)}`);
  const mb = head - 1;
  head = data.rev;
  const { data: rows } = await A.sb.from("vault_revisions").select("merge_base,restored_from").eq("rev", head);
  assert(rows?.length === 1 && rows[0].merge_base === mb && rows[0].restored_from === null, `merge_base not stored: ${JSON.stringify(rows)}`);
  for (const bad of [0, head + 1]) {
    const msg = await rpcError(A.sb, "vault_commit", args({ p_merge_base: bad }));
    assert(msg.includes("vault_bad_merge_base"), `p_merge_base ${bad}: expected vault_bad_merge_base, got "${msg}"`);
  }
  const both = await rpcError(A.sb, "vault_commit", args({ p_merge_base: head - 1, p_restored_from: head - 1 }));
  assert(both.includes("vault_bad_merge_base"), `merge_base with restored_from: expected vault_bad_merge_base, got "${both}"`);
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.head_rev === head, "a rejected merge commit must not move the head");
});

await check("content-base-recorded", async () => {
  const args = (extra) => ({
    p_device: dA1, p_base_rev: head, p_size: 1, p_min_reader: 1, p_app_version: "live-test", p_pending: pending(), ...extra,
  });
  const { data, error } = await A.sb.rpc("vault_commit", args({ p_content_base: 0 }));
  if (error) throw new Error(error.message);
  assert(data?.ok === true && data.rev === head + 1, `content_base 0 commit: ${JSON.stringify(data)}`);
  head = data.rev;
  const { data: rows } = await A.sb.from("vault_revisions").select("merge_base,content_base").eq("rev", head);
  assert(rows?.length === 1 && rows[0].content_base === 0 && rows[0].merge_base === null, `content_base not stored: ${JSON.stringify(rows)}`);
  for (const bad of [-1, head + 1]) {
    const msg = await rpcError(A.sb, "vault_commit", args({ p_content_base: bad }));
    assert(msg.includes("vault_bad_content_base"), `p_content_base ${bad}: expected vault_bad_content_base, got "${msg}"`);
  }
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.head_rev === head, "a rejected commit must not move the head");
});

await check("commit-grants-unchanged", async () => {
  // authenticated may execute (above); anon may not — neither signature form.
  const anon = client();
  const six = { p_device: dA1, p_base_rev: head, p_size: 1, p_min_reader: 1, p_app_version: "x", p_pending: pending() };
  for (const args of [six, { ...six, p_restored_from: 1 }]) {
    const { error } = await anon.rpc("vault_commit", args);
    assert(error && /permission denied/i.test(error.message), `anon vault_commit: ${error ? error.message : "succeeded"}`);
  }
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.head_rev === head, "anon moved the head");
});

await check("put-keys", async () => {
  const k1 = await rpc(A.sb, "vault_put_keys", { p_key_id: "k1", p_keys: { v: 1 }, p_expect_key_id: null });
  assert(k1.ok === true && k1.key_id === "k1", `first put: ${JSON.stringify(k1)}`);
  const k2 = await rpc(A.sb, "vault_put_keys", { p_key_id: "k2", p_keys: { v: 2 }, p_expect_key_id: null });
  assert(k2.ok === false && k2.key_id === "k1", `second first-put must fail: ${JSON.stringify(k2)}`);
  const k3 = await rpc(A.sb, "vault_put_keys", { p_key_id: "k1", p_keys: { v: 3 }, p_expect_key_id: "k1" });
  assert(k3.ok === true, "rewrap with same key_id must succeed");
  const k4 = await rpc(A.sb, "vault_put_keys", { p_key_id: "k9", p_keys: { v: 4 }, p_expect_key_id: "k9" });
  assert(k4.ok === false, "rewrap with a different key_id must fail");
  // Cross-user: B rewrapping with A's key_id, and B's own first put, must not touch A.
  const kb1 = await rpc(B.sb, "vault_put_keys", { p_key_id: "k1", p_keys: { v: 66 }, p_expect_key_id: "k1" });
  assert(kb1.ok === false && kb1.key_id === null, `B rewrap with A's key_id: ${JSON.stringify(kb1)}`);
  const kb2 = await rpc(B.sb, "vault_put_keys", { p_key_id: "kb", p_keys: { v: 77 }, p_expect_key_id: null });
  assert(kb2.ok === true && kb2.key_id === "kb", `B first put: ${JSON.stringify(kb2)}`);
  const { data } = await A.sb.from("vault_keys").select("key_id,keys_json");
  assert(data?.length === 1 && data[0].key_id === "k1" && data[0].keys_json?.v === 3, `A's keys changed: ${JSON.stringify(data)}`);
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.has_keys === true, "has_keys must be true");
});

// ---- Edge Function `vault` + R2 (folded in from the Task 5 edge/R2 smoke) ----
// dA1 and dB are registered and not revoked; dA2 was revoked above.
const blob = randomBytes(200_000);
const blobPath = `blobs/${createHash("sha256").update(blob).digest("hex")}.gnv`;

await check("edge-no-jwt-401", async () => {
  const r = await fetch(`${env.VAULT_TEST_SB_URL}/functions/v1/vault`, {
    method: "POST", headers: { apikey: env.VAULT_TEST_SB_ANON, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "list", device_id: dA1, prefix: "blobs/" }),
  });
  assert(r.status === 401, `expected 401 without a user JWT, got ${r.status}`);
});

await check("edge-presign-put-r2", async () => {
  const r = await edge(A.jwt, { action: "presign", device_id: dA1, ops: [{ method: "PUT", path: blobPath }] });
  assert(r.status === 200 && r.body?.urls?.length === 1, `presign PUT: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  const put = await fetch(r.body.urls[0], { method: "PUT", body: blob });
  assert(put.ok, `R2 PUT via presigned URL: HTTP ${put.status}`);
});

await check("edge-list", async () => {
  const r = await edge(A.jwt, { action: "list", device_id: dA1, prefix: "blobs/" });
  assert(r.status === 200 && r.body?.items?.some((i) => i.path === blobPath && i.size === blob.length),
    `list: HTTP ${r.status} ${JSON.stringify(r.body)?.slice(0, 200)}`);
});

await check("edge-get-roundtrip", async () => {
  const r = await edge(A.jwt, { action: "presign", device_id: dA1, ops: [{ method: "GET", path: blobPath }] });
  assert(r.status === 200, `presign GET: HTTP ${r.status}`);
  const got = Buffer.from(await (await fetch(r.body.urls[0])).arrayBuffer());
  assert(got.equals(blob), `R2 GET returned ${got.length} bytes that do not match`);
});

await check("edge-cross-user-isolation", async () => {
  const r = await edge(B.jwt, { action: "list", device_id: dB, prefix: "blobs/" });
  assert(r.status === 200 && !r.body?.items?.some((i) => i.path === blobPath), `B listed A's blob: HTTP ${r.status}`);
  const g = await edge(B.jwt, { action: "presign", device_id: dA1, ops: [{ method: "GET", path: blobPath }] });
  assert(g.status === 403, `B presigning with A's device id: HTTP ${g.status}`);
  const own = await edge(B.jwt, { action: "presign", device_id: dB, ops: [{ method: "GET", path: blobPath }] });
  if (own.status === 200) {
    const res = await fetch(own.body.urls[0]);
    assert(!res.ok, "B's own presigned GET of the same path returned A's object");
  }
});

await check("edge-bad-paths", async () => {
  const bad = await edge(A.jwt, { action: "presign", device_id: dA1, ops: [{ method: "PUT", path: "../pbc/x" }] });
  assert(bad.status === 400 && bad.body?.error === "bad_path", `traversal path: HTTP ${bad.status}`);
  const rev = await edge(A.jwt, { action: "presign", device_id: dA1, ops: [{ method: "PUT", path: "revs/000000000001.gnv" }] });
  assert(rev.status === 400, `PUT to a revision object must be refused, got HTTP ${rev.status}`);
  const keys = await edge(A.jwt, { action: "delete", device_id: dA1, paths: ["keys.json"] });
  assert(keys.status === 409 && keys.body?.error === "protected", `deleting keys.json: HTTP ${keys.status}`);
});

await check("edge-revoked-device", async () => {
  const r = await edge(A.jwt, { action: "list", device_id: dA2, prefix: "blobs/" });
  assert(r.status === 403 && r.body?.error === "device_revoked", `revoked device: HTTP ${r.status} ${JSON.stringify(r.body)}`);
});

await check("edge-delete", async () => {
  const d = await edge(A.jwt, { action: "delete", device_id: dA1, paths: [blobPath] });
  assert(d.status === 200, `delete: HTTP ${d.status} ${JSON.stringify(d.body)}`);
  const l = await edge(A.jwt, { action: "list", device_id: dA1, prefix: "blobs/" });
  assert(l.status === 200 && !l.body?.items?.some((i) => i.path === blobPath), "blob still listed after delete");
});

await check("edge-wipe", async () => {
  const p = await edge(B.jwt, { action: "presign", device_id: dB, ops: [{ method: "PUT", path: blobPath }] });
  assert(p.status === 200, `B presign PUT: HTTP ${p.status}`);
  assert((await fetch(p.body.urls[0], { method: "PUT", body: blob })).ok, "B R2 PUT failed");
  const noConfirm = await edge(B.jwt, { action: "wipe" });
  assert(noConfirm.status === 400 && noConfirm.body?.error === "confirm_required", `wipe without confirm: HTTP ${noConfirm.status}`);
  const w = await edge(B.jwt, { action: "wipe", confirm: "WIPE" });
  assert(w.status === 200 && w.body?.ok === true && w.body.deleted >= 1, `wipe: HTTP ${w.status} ${JSON.stringify(w.body)}`);
  for (const t of ["vault_heads", "vault_revisions", "vault_devices", "vault_keys"]) {
    const { data } = await B.sb.from(t).select("*");
    assert((data || []).length === 0, `B's ${t} not empty after wipe`);
  }
  const s = await rpc(A.sb, "vault_status", { p_device: dA1 });
  assert(s.registered === true && s.has_keys === true, "B's wipe touched A");
});

if (env.VAULT_TEST_USER_C && env.VAULT_TEST_PASS_C) {
  await check("unapproved-blocked", async () => {
    const C = await signIn(env.VAULT_TEST_USER_C, env.VAULT_TEST_PASS_C);
    for (const [name, args] of [
      ["vault_status", { p_device: randomUUID() }],
      ["vault_register_device", { p_device: randomUUID(), p_name: "c" }],
      ["vault_wipe_rows", {}],
    ]) {
      const msg = await rpcError(C.sb, name, args);
      assert(msg.includes("vault_not_allowed"), `${name} for unapproved user: "${msg}"`);
    }
    const e = await edge(C.jwt, { action: "list", device_id: randomUUID(), prefix: "blobs/" });
    assert(e.status === 403 && e.body?.error === "not_allowed", `Edge for unapproved user: HTTP ${e.status}`);
  });
} else {
  console.log("  skip unapproved-blocked (no VAULT_TEST_USER_C)");
}

await check("wipe-rows", async () => {
  await rpc(A.sb, "vault_wipe_rows", {});
  for (const t of ["vault_heads", "vault_revisions", "vault_devices", "vault_keys"]) {
    const { data } = await A.sb.from(t).select("*");
    assert((data || []).length === 0, `${t} not empty after wipe`);
  }
});
await rpc(B.sb, "vault_wipe_rows", {});

const failed = results.filter(([, ok]) => !ok);
console.log(`vault-live-test: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
