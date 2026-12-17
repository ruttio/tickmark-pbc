// =====================================================================
//  Edge Function: `vault` — Gnosis end-to-end-encrypted multi-device sync.
//  Deploy WITH jwt verification (config.toml: verify_jwt = true).
//
//  The bucket only ever holds ciphertext (encrypted on the device, in Rust).
//  This function never sees plaintext or keys; it hands out short-lived
//  presigned URLs and does the few object operations a device must not do
//  with a raw URL (list, delete with guards, promote, wipe).
//
//  Bucket: R2_VAULT_BUCKET (default "gnosis-vault") with its OWN credentials
//  R2_VAULT_ACCESS_KEY_ID / R2_VAULT_SECRET_ACCESS_KEY (+ shared
//  R2_ACCOUNT_ID). It imports only `makeR2` from _shared/r2-core.ts, which
//  reads no env at load. It never loads the portal's client module, so it
//  needs none of the portal's secrets and holds none of its credentials
//  (test/r2-isolation.test.js enforces this).
//
//  Every object key is `{uid}/{path}`: uid is the JWT user's id, prefixed
//  here; it is never read from the body. `path` must match PATH_RE exactly.
//
//  Supabase access: ONLY the user-JWT client. The vault migration revokes
//  anon AND service_role on every vault table and function, so an admin
//  client would get "permission denied" (and auth.uid() would be null).
//
//  Actions (POST JSON, user JWT in Authorization). Every action except
//  `wipe` needs `device_id` (uuid) of a registered, non-revoked device.
//    presign { ops:[{method:"GET"|"PUT", path}] }  -> { urls:[string] }
//    list    { prefix:"blobs/"|"revs/", cursor? }  -> { items:[{path,size,lastModified}], cursor? }
//    delete  { paths:[path] }                       -> { ok:true }
//    promote { rev, pending }                       -> { ok:true[, pending_left:true] }
//    wipe    { confirm:"WIPE" }                     -> { ok:true, deleted:n }
//  Errors: 401 unauthorized ; 403 not_allowed | device_revoked ;
//  400 bad_json | bad_action | bad_device | bad_ops | bad_path | bad_paths |
//      bad_prefix | bad_cursor | bad_rev | confirm_required ;
//  404 not_found ; 409 pending_committed | protected | not_pending |
//      wrong_device | exists ; 500 (see each action). Every response,
//  errors included, is JSON with CORS headers.
// =====================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { makeR2 } from "../_shared/r2-core.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;

const PRESIGN_TTL = 300;    // seconds (spec §5.4)
const MAX_OPS = 200;        // presign ops per call
const MAX_DELETE = 1000;    // paths per delete call
const DELETE_BATCH = 100;   // keys per deleteObjects call (parallel DELETEs)
const LIST_PAGE = 1000;     // items per list page (one R2 request)
const MAX_CURSOR = 256;
const MAX_REV = 999_999_999_999; // revs/{rev:012d}.gnv has 12 digits

// The only object paths a device may name (relative to `{uid}/`).
const PATH_RE = /^(keys\.json|revs\/(\d{12}|pending-[0-9a-f-]{36})\.gnv|blobs\/[0-9a-f]{64}\.gnv)$/;
const REV_RE = /^revs\/(\d{12})\.gnv$/;
const PENDING_RE = /^revs\/pending-[0-9a-f-]{36}\.gnv$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", ...cors } });

const validPath = (p: unknown): p is string => typeof p === "string" && PATH_RE.test(p);
const revPath = (rev: number) => `revs/${String(rev).padStart(12, "0")}.gnv`;

// Built on first use, not at module load: a missing secret must become a JSON
// 500, not a boot crash (aws4fetch throws on an undefined access key).
type Store = ReturnType<typeof makeR2>;
let store: Store | null = null;
function vaultStore(): Store | null {
  if (store) return store;
  const accountId = Deno.env.get("R2_ACCOUNT_ID");
  const accessKeyId = Deno.env.get("R2_VAULT_ACCESS_KEY_ID");
  const secretAccessKey = Deno.env.get("R2_VAULT_SECRET_ACCESS_KEY");
  if (!accountId || !accessKeyId || !secretAccessKey) return null;
  store = makeR2({
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket: Deno.env.get("R2_VAULT_BUCKET") || "gnosis-vault",
  });
  return store;
}

// deleteObjects fires one DELETE per key in parallel; keep each burst small.
async function deleteAll(r2: Store, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    await r2.deleteObjects(keys.slice(i, i + DELETE_BATCH));
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  try {
    return await handle(req);
  } catch (e) {
    console.error("vault error:", (e as Error)?.message);
    return json({ error: "server_error" }, 500);
  }
});

async function handle(req: Request): Promise<Response> {
  const sb = createClient(SUPABASE_URL, ANON, {
    global: { headers: { Authorization: req.headers.get("Authorization") || "" } },
  });
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return json({ error: "unauthorized" }, 401);
  const uid: string = user.id;
  const base = `${uid}/`;

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const action = body?.action;
  if (!["presign", "list", "delete", "promote", "wipe"].includes(action)) return json({ error: "bad_action" }, 400);

  const device: string = typeof body.device_id === "string" ? body.device_id : "";
  if (action !== "wipe" && !UUID_RE.test(device)) return json({ error: "bad_device" }, 400);

  const r2 = vaultStore();
  if (!r2) return json({ error: "not_configured" }, 500);

  // vault_status raises vault_not_allowed for an unapproved user; with a
  // device it also tells us whether that device may still sync, and gives
  // the current head_rev. `wipe` passes no device: a user who lost every
  // machine must still be able to start over.
  type Gate = { denied: Response | null; headRev: number };
  async function gate(p_device: string | null): Promise<Gate> {
    const { data, error } = await sb.rpc("vault_status", { p_device });
    if (error) {
      if (String(error.message || "").includes("vault_not_allowed")) return { denied: json({ error: "not_allowed" }, 403), headRev: 0 };
      console.error("vault_status failed:", error.message);
      return { denied: json({ error: "status_failed" }, 500), headRev: 0 };
    }
    if (p_device !== null && (!data || data.revoked || !data.registered)) {
      return { denied: json({ error: "device_revoked" }, 403), headRev: 0 };
    }
    return { denied: null, headRev: Number(data?.head_rev || 0) };
  }

  // Pending paths that a revision row still records (the object is that
  // revision's only copy until promote). Throws on a read error: fail closed.
  async function referencedPending(paths: string[]): Promise<string[]> {
    const pend = [...new Set(paths.filter((p) => PENDING_RE.test(p)))];
    if (!pend.length) return [];
    const { data, error } = await sb.from("vault_revisions")
      .select("pending_path").eq("user_id", uid).in("pending_path", pend);
    if (error) throw new Error(`pending lookup failed: ${error.message}`);
    return (data || []).map((r: { pending_path: string }) => r.pending_path);
  }

  // -------------------------------------------------------------------
  if (action === "presign") {
    const ops = body.ops;
    if (!Array.isArray(ops) || ops.length < 1 || ops.length > MAX_OPS) return json({ error: "bad_ops" }, 400);
    for (const op of ops) {
      if (!op || typeof op !== "object" || (op.method !== "GET" && op.method !== "PUT")) {
        return json({ error: "bad_ops" }, 400);
      }
    }
    for (const op of ops) {
      if (!validPath(op.path)) return json({ error: "bad_path" }, 400);
      // revs/{rev}.gnv is written only by promote (server-side copy).
      if (op.method === "PUT" && REV_RE.test(op.path)) return json({ error: "bad_path" }, 400);
    }

    const g = await gate(device);
    if (g.denied) return g.denied;

    const taken = await referencedPending(ops.filter((o) => o.method === "PUT").map((o) => o.path));
    if (taken.length) return json({ error: "pending_committed", path: taken[0] }, 409);

    const urls = await Promise.all(ops.map((o) =>
      o.method === "PUT" ? r2.presignPut(base + o.path, PRESIGN_TTL) : r2.presignGet(base + o.path, PRESIGN_TTL)
    ));
    return json({ urls });
  }

  // -------------------------------------------------------------------
  // One R2 ListObjectsV2 request per page: start-after = {uid}/{cursor},
  // max-keys = LIST_PAGE. The cursor is the last path of the previous page,
  // a key cursor (not an offset), so it stays correct when objects are
  // deleted between pages.
  if (action === "list") {
    const prefix = body.prefix;
    if (prefix !== "blobs/" && prefix !== "revs/") return json({ error: "bad_prefix" }, 400);
    const cursor = body.cursor ?? "";
    if (typeof cursor !== "string" || cursor.length > MAX_CURSOR) return json({ error: "bad_cursor" }, 400);

    const g = await gate(device);
    if (g.denied) return g.denied;

    const full = base + prefix;
    const page = await r2.listPage(full, cursor ? base + cursor : undefined, LIST_PAGE);
    const items = page.objects
      .filter((o) => o.key.startsWith(full))
      .map((o) => ({ path: o.key.slice(base.length), size: o.size, lastModified: o.lastModified }))
      .filter((i) => !cursor || i.path > cursor)
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const lastKey = page.objects.length ? page.objects[page.objects.length - 1].key : "";
    if (page.truncated && lastKey.startsWith(full)) {
      return json({ items, cursor: lastKey.slice(base.length) });
    }
    return json({ items });
  }

  // -------------------------------------------------------------------
  if (action === "delete") {
    const paths = body.paths;
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_DELETE) return json({ error: "bad_paths" }, 400);
    for (const p of paths) if (!validPath(p)) return json({ error: "bad_path" }, 400);
    // keys.json holds the wrapped DK: losing it makes the vault unreadable.
    if (paths.includes("keys.json")) return json({ error: "protected", path: "keys.json" }, 409);

    const g = await gate(device);
    if (g.denied) return g.denied;

    // revs/K is deletable only for K < head_rev. K = head is the current
    // state. K > head is not committed yet, and a concurrent commit +
    // promote could make it real right after this check, so a stale or
    // retried delete must not be able to remove it.
    for (const p of paths) {
      const m = REV_RE.exec(p);
      if (m && Number(m[1]) >= g.headRev) return json({ error: "protected", path: p }, 409);
    }
    // A pending object a revision still points at is that revision's only copy.
    const taken = await referencedPending(paths);
    if (taken.length) return json({ error: "protected", path: taken[0] }, 409);

    try {
      await deleteAll(r2, [...new Set(paths as string[])].map((p) => base + p));
    } catch (e) {
      console.error("vault delete failed:", (e as Error).message);
      return json({ error: "delete_failed" }, 500);
    }
    return json({ ok: true });
  }

  // -------------------------------------------------------------------
  // Move a committed revision from its pending name to revs/{rev:012d}.gnv.
  // Order: check row → destination check → copy → vault_set_promoted →
  // delete pending. Until vault_set_promoted runs the row still names the
  // pending object, so readers fall back to it.
  if (action === "promote") {
    const rev = body.rev;
    if (!Number.isSafeInteger(rev) || rev < 1 || rev > MAX_REV) return json({ error: "bad_rev" }, 400);
    const pending = body.pending;
    if (typeof pending !== "string" || !PENDING_RE.test(pending)) return json({ error: "bad_path" }, 400);

    const g = await gate(device);
    if (g.denied) return g.denied;

    const { data: row, error: rowErr } = await sb.from("vault_revisions")
      .select("rev,device_id,pending_path").eq("user_id", uid).eq("rev", rev).maybeSingle();
    if (rowErr) throw new Error(`revision lookup failed: ${rowErr.message}`);
    if (!row) return json({ error: "not_found" }, 404);
    if (row.pending_path !== pending) return json({ error: "not_pending" }, 409);
    if (String(row.device_id || "").toLowerCase() !== device.toLowerCase()) {
      return json({ error: "wrong_device" }, 409);
    }

    const src = base + pending;
    const dst = base + revPath(rev);
    // Never overwrite a revision object. If the destination already exists
    // and HEAD shows the same size and etag as the pending object, it is our
    // own earlier copy (a retry after vault_set_promoted failed): skip the
    // copy and finish. Anything else is refused.
    const dstHead = await r2.headObject(dst);
    if (dstHead) {
      const srcHead = await r2.headObject(src);
      const same = !!srcHead && !!dstHead.etag && srcHead.etag === dstHead.etag && srcHead.size === dstHead.size;
      if (!same) return json({ error: "exists" }, 409);
    } else {
      try {
        await r2.copyObject(src, dst);
      } catch (e) {
        console.error("vault promote copy failed:", (e as Error).message);
        return json({ error: "copy_failed" }, 500);
      }
    }

    const { error: promErr } = await sb.rpc("vault_set_promoted", { p_rev: rev });
    if (promErr) {
      console.error("vault_set_promoted failed:", promErr.message);
      return json({ error: "promote_failed" }, 500);
    }

    // The row now points at revs/…; the pending object is garbage. If this
    // delete fails it is an orphan for GC, not a correctness problem.
    try {
      await r2.deleteObjects([src]);
    } catch (e) {
      console.error("vault promote cleanup failed:", (e as Error).message);
      return json({ ok: true, pending_left: true });
    }
    return json({ ok: true });
  }

  // -------------------------------------------------------------------
  // Objects first, rows last: if any object survives we stop before the
  // rows go, so a retry still finds everything it needs to finish.
  if (action === "wipe") {
    if (body.confirm !== "WIPE") return json({ error: "confirm_required" }, 400);

    const g = await gate(null);
    if (g.denied) return g.denied;

    const keys = (await r2.listObjects(base)).map((o) => o.key).filter((k) => k.startsWith(base));
    try {
      await deleteAll(r2, keys);
    } catch (e) {
      console.error("vault wipe delete failed:", (e as Error).message);
      return json({ error: "delete_failed" }, 500);
    }

    const { error: wipeErr } = await sb.rpc("vault_wipe_rows");
    if (wipeErr) {
      console.error("vault_wipe_rows failed:", wipeErr.message);
      return json({ error: "wipe_rows_failed" }, 500);
    }
    return json({ ok: true, deleted: keys.length });
  }

  return json({ error: "bad_action" }, 400);
}
