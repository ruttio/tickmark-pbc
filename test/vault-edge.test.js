// =====================================================================
//  Tests for supabase/functions/vault/index.ts — the Edge Function that
//  hands Gnosis presigned URLs for the encrypted sync bucket (gnosis-vault).
//
//  Same harness idea as portal-edge.test.js: the REAL, unmodified Deno file
//  is imported after shimming only its environment:
//    - esm.sh supabase-js → a fake client whose auth.getUser / rpc / from()
//      answer from per-test queues and record every call;
//    - ../_shared/r2-core.ts → makeR2 returns a stub whose methods are vi.fn()
//      (../_shared/r2.ts is mocked to THROW: the vault must never load it);
//    - Deno.env / Deno.serve → dummy secrets + capture of the handler.
//
//  Every vault RPC and vault table read must go through the user-JWT client:
//  the migration revokes anon AND service_role on all vault objects.
// =====================================================================
import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => {
  const state = {
    user: { id: "11111111-2222-3333-4444-555555555555" },
    rpcQueues: new Map(),
    tableQueues: new Map(),
    calls: [],      // rpc + table calls, in order
    seq: [],        // rpc + R2 calls, in order (for ordering assertions)
    clients: [],    // createClient arguments
  };

  function shift(map, key, label) {
    const q = map.get(key);
    if (!q || !q.length) throw new Error(`vault-edge harness: nothing queued for ${label} "${key}"`);
    return q.shift();
  }

  function builder(table) {
    const record = { table, ops: [] };
    state.calls.push(record);
    const resolve = () => shift(state.tableQueues, table, "table");
    const chain = {};
    for (const m of ["select", "eq", "in", "not", "is", "order", "limit"]) {
      chain[m] = (...a) => { record.ops.push([m, ...a]); return chain; };
    }
    chain.maybeSingle = () => Promise.resolve(resolve());
    chain.then = (ok, err) => Promise.resolve(resolve()).then(ok, err);
    return chain;
  }

  const client = {
    auth: {
      getUser: async () => {
        if (state.getUserThrows) throw new Error("auth down");
        return { data: { user: state.user }, error: null };
      },
    },
    from: (table) => builder(table),
    rpc: (name, args) => {
      state.calls.push({ rpc: name, args });
      state.seq.push(`rpc:${name}`);
      return Promise.resolve(shift(state.rpcQueues, name, "rpc"));
    },
  };

  const r2 = {
    presignGet: vi.fn(),
    presignPut: vi.fn(),
    headObject: vi.fn(),
    deleteObjects: vi.fn(),
    listObjects: vi.fn(),
    listPage: vi.fn(),
    copyObject: vi.fn(),
  };
  const makeR2 = vi.fn(() => r2);

  return { state, client, r2, makeR2 };
});

vi.mock("https://esm.sh/@supabase/supabase-js@2", () => ({
  createClient: (url, key, opts) => { H.state.clients.push({ url, key, opts }); return H.client; },
}));
vi.mock("../supabase/functions/_shared/r2-core.ts", () => ({ makeR2: (...a) => H.makeR2(...a) }));
vi.mock("../supabase/functions/_shared/r2.ts", () => {
  throw new Error("vault/index.ts must not import _shared/r2.ts (it builds the pbc client at load)");
});

const ENV = {
  SUPABASE_URL: "https://project.supabase.test",
  SUPABASE_ANON_KEY: "anon-test-key",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test-key",
  R2_ACCOUNT_ID: "acct",
  // No R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET: the vault must not need them.
  R2_VAULT_ACCESS_KEY_ID: "vault-ak",
  R2_VAULT_SECRET_ACCESS_KEY: "vault-sk",
};
let handler;
vi.stubGlobal("Deno", {
  env: { get: (k) => ENV[k] },
  serve: (fn) => { handler = fn; },
});

await import("../supabase/functions/vault/index.ts");

const UID = H.state.user.id;
const DEV = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const HEX = "0123456789abcdef".repeat(4);
const PENDING = "revs/pending-0f0e0d0c-0b0a-4908-8706-050403020100.gnv";

function queueRpc(name, response) {
  if (!H.state.rpcQueues.has(name)) H.state.rpcQueues.set(name, []);
  H.state.rpcQueues.get(name).push(response);
}
function queueFrom(table, response) {
  if (!H.state.tableQueues.has(table)) H.state.tableQueues.set(table, []);
  H.state.tableQueues.get(table).push(response);
}
const okStatus = (extra = {}) =>
  queueRpc("vault_status", { data: { revoked: false, registered: true, head_rev: 0, ...extra }, error: null });
const rpcCalls = (name) => H.state.calls.filter((c) => c.rpc === name);
const tableCalls = (table) => H.state.calls.filter((c) => c.table === table);

async function call(body, { auth = "Bearer user-jwt", method = "POST" } = {}) {
  const headers = auth ? { Authorization: auth } : {};
  const req = new Request("https://fn.test/vault", {
    method,
    headers,
    body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const res = await handler(req);
  let json = null;
  try { json = await res.clone().json(); } catch { /* non-JSON (OPTIONS) */ }
  return { status: res.status, body: json, res };
}

beforeEach(() => {
  H.state.user = { id: UID };
  H.state.getUserThrows = false;
  // Error paths log through console.error; keep the test output clean.
  vi.spyOn(console, "error").mockImplementation(() => {});
  H.state.rpcQueues.clear();
  H.state.tableQueues.clear();
  H.state.calls.length = 0;
  H.state.seq.length = 0;
  H.state.clients.length = 0;
  H.r2.presignGet.mockReset().mockImplementation(async (k) => `https://signed.test/get/${k}`);
  H.r2.presignPut.mockReset().mockImplementation(async (k) => `https://signed.test/put/${k}`);
  H.r2.headObject.mockReset().mockImplementation(async (k) => { H.state.seq.push(`head:${k}`); return null; });
  H.r2.deleteObjects.mockReset().mockImplementation(async (ks) => { H.state.seq.push(`delete:${ks.join(",")}`); });
  H.r2.listObjects.mockReset().mockImplementation(async (p) => { H.state.seq.push(`list:${p}`); return []; });
  H.r2.listPage.mockReset().mockImplementation(async () => ({ objects: [], truncated: false }));
  H.r2.copyObject.mockReset().mockImplementation(async (s, d) => { H.state.seq.push(`copy:${s}->${d}`); });
});

// ---------------------------------------------------------------------
describe("transport + auth", () => {
  it("answers CORS preflight and refuses non-POST", async () => {
    const pre = await call(null, { method: "OPTIONS" });
    expect(pre.status).toBe(200);
    expect(pre.res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await call(null, { method: "GET" })).status).toBe(405);
  });

  it("rejects-no-jwt: 401 when there is no user, before any RPC or R2 call", async () => {
    H.state.user = null;
    const r = await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: "keys.json" }] }, { auth: "" });
    expect(r.status).toBe(401);
    expect(H.state.calls).toHaveLength(0);
    expect(H.r2.presignGet).not.toHaveBeenCalled();
  });

  it("400 on bad JSON, unknown action and a missing / malformed device_id", async () => {
    expect((await call("{not json")).body).toEqual({ error: "bad_json" });
    expect((await call({ action: "nope", device_id: DEV })).body).toEqual({ error: "bad_action" });
    for (const device_id of [undefined, "", "not-a-uuid", 5, `${DEV}x`]) {
      const r = await call({ action: "presign", device_id, ops: [{ method: "GET", path: "keys.json" }] });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "bad_device" });
    }
    expect(rpcCalls("vault_status")).toHaveLength(0);
  });

  it("only ever builds supabase clients with the anon key + the caller's JWT (never service role)", async () => {
    okStatus();
    await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: "keys.json" }] });
    expect(H.state.clients.length).toBeGreaterThan(0);
    for (const c of H.state.clients) {
      expect(c.key).toBe("anon-test-key");
      expect(c.opts?.global?.headers?.Authorization).toBe("Bearer user-jwt");
    }
  });

  it("an unexpected throw (even in getUser) is a JSON 500 with CORS", async () => {
    H.state.getUserThrows = true;
    const r = await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: "keys.json" }] });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: "server_error" });
    expect(r.res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(r.res.headers.get("Content-Type")).toBe("application/json");
  });
});

// Re-import the function with a different env. The module caches its R2
// client, so each case needs a fresh module instance.
async function withEnv(patch, fn) {
  const saved = { ...ENV };
  const savedHandler = handler;
  Object.assign(ENV, patch);
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete ENV[k];
  try {
    vi.resetModules();
    await import("../supabase/functions/vault/index.ts");
    await fn();
  } finally {
    for (const k of Object.keys(ENV)) delete ENV[k];
    Object.assign(ENV, saved);
    handler = savedHandler;
  }
}

// ---------------------------------------------------------------------
describe("configuration", () => {
  it("500 not_configured (JSON + CORS) when a vault secret is missing, and no R2 client is built", async () => {
    for (const missing of ["R2_ACCOUNT_ID", "R2_VAULT_ACCESS_KEY_ID", "R2_VAULT_SECRET_ACCESS_KEY"]) {
      H.makeR2.mockClear();
      await withEnv({ [missing]: undefined }, async () => {
        const r = await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: "keys.json" }] });
        expect(r.status, missing).toBe(500);
        expect(r.body).toEqual({ error: "not_configured" });
        expect(r.res.headers.get("Access-Control-Allow-Origin")).toBe("*");
        expect(H.makeR2).not.toHaveBeenCalled();
        expect(rpcCalls("vault_status")).toHaveLength(0);
      });
    }
  });

  it("R2_VAULT_BUCKET overrides the default bucket name", async () => {
    H.makeR2.mockClear();
    await withEnv({ R2_VAULT_BUCKET: "gnosis-vault-test" }, async () => {
      okStatus();
      const r = await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: "keys.json" }] });
      expect(r.status).toBe(200);
      expect(H.makeR2).toHaveBeenCalledTimes(1);
      expect(H.makeR2.mock.calls[0][0]).toEqual({
        accountId: "acct", accessKeyId: "vault-ak", secretAccessKey: "vault-sk", bucket: "gnosis-vault-test",
      });
    });
  });
});

// ---------------------------------------------------------------------
describe("device gate", () => {
  const presign = () => call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: "keys.json" }] });

  it("calls vault_status with the body's device_id", async () => {
    okStatus();
    expect((await presign()).status).toBe(200);
    expect(rpcCalls("vault_status")[0].args).toEqual({ p_device: DEV });
  });

  it("revoked-device-403", async () => {
    okStatus({ revoked: true });
    const r = await presign();
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "device_revoked" });
    expect(H.r2.presignGet).not.toHaveBeenCalled();
  });

  it("an unregistered device is refused like a revoked one", async () => {
    okStatus({ registered: false });
    const r = await presign();
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "device_revoked" });
  });

  it("unapproved-403: vault_not_allowed → not_allowed", async () => {
    queueRpc("vault_status", { data: null, error: { message: "vault_not_allowed" } });
    const r = await presign();
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "not_allowed" });
    expect(H.r2.presignGet).not.toHaveBeenCalled();
  });

  it("any other status error is a 500, never a pass", async () => {
    queueRpc("vault_status", { data: null, error: { message: "boom" } });
    expect((await presign()).status).toBe(500);
    expect(H.r2.presignGet).not.toHaveBeenCalled();
  });

  it("gates list, delete and promote too", async () => {
    for (const body of [
      { action: "list", prefix: "blobs/" },
      { action: "delete", paths: [`blobs/${HEX}.gnv`] },
      { action: "promote", rev: 1, pending: PENDING },
    ]) {
      okStatus({ revoked: true });
      const r = await call({ ...body, device_id: DEV });
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ error: "device_revoked" });
    }
    expect(H.r2.listPage).not.toHaveBeenCalled();
    expect(H.r2.listObjects).not.toHaveBeenCalled();
    expect(H.r2.deleteObjects).not.toHaveBeenCalled();
    expect(H.r2.copyObject).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------
describe("presign", () => {
  it("prefixes-uid: GET blobs/<64hex>.gnv signs <uid>/blobs/<64hex>.gnv for 300 s", async () => {
    okStatus();
    const r = await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: `blobs/${HEX}.gnv` }] });
    expect(r.status).toBe(200);
    expect(H.r2.presignGet).toHaveBeenCalledWith(`${UID}/blobs/${HEX}.gnv`, 300);
    expect(r.body).toEqual({ urls: [`https://signed.test/get/${UID}/blobs/${HEX}.gnv`] });
  });

  it("never takes a uid from the body", async () => {
    okStatus();
    await call({
      action: "presign", device_id: DEV, uid: "99999999-9999-9999-9999-999999999999", user_id: "x",
      ops: [{ method: "GET", path: "keys.json" }],
    });
    expect(H.r2.presignGet).toHaveBeenCalledWith(`${UID}/keys.json`, 300);
  });

  it("returns urls in op order; PUT keys.json, blobs and an unreferenced pending path are allowed", async () => {
    okStatus();
    queueFrom("vault_revisions", { data: [], error: null });
    const ops = [
      { method: "PUT", path: "keys.json" },
      { method: "GET", path: "revs/000000000007.gnv" },
      { method: "PUT", path: `blobs/${HEX}.gnv` },
      { method: "PUT", path: PENDING },
    ];
    const r = await call({ action: "presign", device_id: DEV, ops });
    expect(r.status).toBe(200);
    expect(r.body.urls).toEqual([
      `https://signed.test/put/${UID}/keys.json`,
      `https://signed.test/get/${UID}/revs/000000000007.gnv`,
      `https://signed.test/put/${UID}/blobs/${HEX}.gnv`,
      `https://signed.test/put/${UID}/${PENDING}`,
    ]);
    expect(H.r2.presignPut).toHaveBeenCalledWith(`${UID}/keys.json`, 300);
    const [sel] = tableCalls("vault_revisions");
    expect(sel.ops).toContainEqual(["in", "pending_path", [PENDING]]);
  });

  it("rejects-traversal: every bad path is a 400 before any RPC or R2 call", async () => {
    const bad = [
      "../x",
      `blobs/../../other/keys.json`,
      "/abs",
      "/keys.json",
      "blobs/ABC.gnv",
      `blobs/${HEX.toUpperCase()}.gnv`,
      `blobs/${HEX}.gnv/`,
      `blobs/${HEX}.gnv\n`,
      `${UID}/keys.json`,
      "keys.json.bak",
      "revs/1.gnv",
      "revs/pending-0F0E0D0C-0B0A-4908-8706-050403020100.gnv",
      "%2e%2e/keys.json",
      "",
      5,
      null,
    ];
    for (const path of bad) {
      for (const method of ["GET", "PUT"]) {
        const r = await call({ action: "presign", device_id: DEV, ops: [{ method, path }] });
        expect(r.status, JSON.stringify(path)).toBe(400);
        expect(r.body).toEqual({ error: "bad_path" });
      }
    }
    const put = await call({ action: "presign", device_id: DEV, ops: [{ method: "PUT", path: "revs/000000000001.gnv" }] });
    expect(put.status).toBe(400);
    expect(put.body).toEqual({ error: "bad_path" });
    expect(H.state.calls).toHaveLength(0);
    expect(H.r2.presignGet).not.toHaveBeenCalled();
    expect(H.r2.presignPut).not.toHaveBeenCalled();
  });

  it("one bad op fails the whole batch (nothing signed)", async () => {
    const r = await call({
      action: "presign", device_id: DEV,
      ops: [{ method: "GET", path: "keys.json" }, { method: "PUT", path: "revs/000000000002.gnv" }],
    });
    expect(r.status).toBe(400);
    expect(H.r2.presignGet).not.toHaveBeenCalled();
  });

  it("bad_ops: empty, not an array, > 200 ops, unknown method", async () => {
    const many = Array.from({ length: 201 }, () => ({ method: "GET", path: "keys.json" }));
    for (const ops of [[], undefined, "x", many, [{ method: "DELETE", path: "keys.json" }], [null]]) {
      const r = await call({ action: "presign", device_id: DEV, ops });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "bad_ops" });
    }
    okStatus();
    const ok = await call({ action: "presign", device_id: DEV, ops: many.slice(0, 200) });
    expect(ok.status).toBe(200);
    expect(ok.body.urls).toHaveLength(200);
  });

  it("refuses PUT to a pending path a revision row still references (409, nothing signed)", async () => {
    okStatus();
    queueFrom("vault_revisions", { data: [{ pending_path: PENDING }], error: null });
    const r = await call({
      action: "presign", device_id: DEV,
      ops: [{ method: "PUT", path: `blobs/${HEX}.gnv` }, { method: "PUT", path: PENDING }],
    });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "pending_committed", path: PENDING });
    expect(H.r2.presignPut).not.toHaveBeenCalled();
  });

  it("GET of a referenced pending path is fine and needs no table read", async () => {
    okStatus();
    const r = await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: PENDING }] });
    expect(r.status).toBe(200);
    expect(tableCalls("vault_revisions")).toHaveLength(0);
  });

  it("a failed pending lookup is a 500 (fail closed)", async () => {
    okStatus();
    queueFrom("vault_revisions", { data: null, error: { message: "permission denied" } });
    const r = await call({ action: "presign", device_id: DEV, ops: [{ method: "PUT", path: PENDING }] });
    expect(r.status).toBe(500);
    expect(H.r2.presignPut).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------
describe("list", () => {
  const obj = (rel, size = 1) => ({ key: `${UID}/${rel}`, size, lastModified: 1700000000000 });
  // A fake bucket that answers listPage like ListObjectsV2 (prefix,
  // start-after, max-keys, key order, IsTruncated).
  const fakeBucket = (objects) => {
    const sorted = [...objects].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    H.r2.listPage.mockImplementation(async (prefix, startAfter, maxKeys = 1000) => {
      const match = sorted.filter((o) => o.key.startsWith(prefix) && (!startAfter || o.key > startAfter));
      return { objects: match.slice(0, maxKeys), truncated: match.length > maxKeys };
    });
  };

  it("lists under <uid>/<prefix> with ONE listPage call and returns paths relative to <uid>/", async () => {
    okStatus();
    fakeBucket([obj(`blobs/${"b".repeat(64)}.gnv`, 9), obj(`blobs/${"a".repeat(64)}.gnv`, 5), obj("keys.json")]);
    const r = await call({ action: "list", device_id: DEV, prefix: "blobs/" });
    expect(r.status).toBe(200);
    expect(H.r2.listPage).toHaveBeenCalledTimes(1);
    expect(H.r2.listPage).toHaveBeenCalledWith(`${UID}/blobs/`, undefined, 1000);
    expect(H.r2.listObjects).not.toHaveBeenCalled();
    expect(r.body).toEqual({
      items: [
        { path: `blobs/${"a".repeat(64)}.gnv`, size: 5, lastModified: 1700000000000 },
        { path: `blobs/${"b".repeat(64)}.gnv`, size: 9, lastModified: 1700000000000 },
      ],
    });
  });

  it("rejects any prefix other than blobs/ or revs/", async () => {
    for (const prefix of [undefined, "", "keys.json", "../", "blobs", "revs/0", `${UID}/blobs/`]) {
      const r = await call({ action: "list", device_id: DEV, prefix });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "bad_prefix" });
    }
    expect(H.r2.listPage).not.toHaveBeenCalled();
  });

  it("pages at 1000 items: cursor = last path, passed back as start-after <uid>/<cursor>", async () => {
    fakeBucket(Array.from({ length: 1500 }, (_, i) => obj(`revs/${String(i + 1).padStart(12, "0")}.gnv`)));
    okStatus();
    const p1 = await call({ action: "list", device_id: DEV, prefix: "revs/" });
    expect(p1.body.items).toHaveLength(1000);
    expect(p1.body.items[0].path).toBe("revs/000000000001.gnv");
    expect(p1.body.cursor).toBe("revs/000000001000.gnv");
    okStatus();
    const p2 = await call({ action: "list", device_id: DEV, prefix: "revs/", cursor: p1.body.cursor });
    expect(H.r2.listPage).toHaveBeenLastCalledWith(`${UID}/revs/`, `${UID}/revs/000000001000.gnv`, 1000);
    expect(p2.body.items).toHaveLength(500);
    expect(p2.body.items[0].path).toBe("revs/000000001001.gnv");
    expect(p2.body).not.toHaveProperty("cursor");
    expect(H.r2.listPage).toHaveBeenCalledTimes(2);
  });

  it("rejects a non-string or oversize cursor", async () => {
    for (const cursor of [5, {}, "x".repeat(300)]) {
      const r = await call({ action: "list", device_id: DEV, prefix: "revs/", cursor });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "bad_cursor" });
    }
  });

  it("drops any key that is not under <uid>/<prefix> (defence in depth)", async () => {
    okStatus();
    H.r2.listPage.mockResolvedValue({
      objects: [
        { key: `99999999-9999-9999-9999-999999999999/blobs/${HEX}.gnv`, size: 1, lastModified: 0 },
        obj(`blobs/${HEX}.gnv`),
      ],
      truncated: false,
    });
    const r = await call({ action: "list", device_id: DEV, prefix: "blobs/" });
    expect(r.body.items.map((i) => i.path)).toEqual([`blobs/${HEX}.gnv`]);
  });

  it("R2 list failure is a 500", async () => {
    okStatus();
    H.r2.listPage.mockRejectedValue(new Error("R2 list failed (500)"));
    expect((await call({ action: "list", device_id: DEV, prefix: "blobs/" })).status).toBe(500);
  });
});

// ---------------------------------------------------------------------
describe("delete", () => {
  it("delete-refuses-head-and-keys", async () => {
    // keys.json: refused before any lookup
    let r = await call({ action: "delete", device_id: DEV, paths: [`blobs/${HEX}.gnv`, "keys.json"] });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "protected", path: "keys.json" });
    expect(H.state.calls).toHaveLength(0);

    // the head revision's object (head_rev from vault_status)
    okStatus({ head_rev: 5 });
    r = await call({ action: "delete", device_id: DEV, paths: ["revs/000000000004.gnv", "revs/000000000005.gnv"] });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "protected", path: "revs/000000000005.gnv" });

    expect(H.r2.deleteObjects).not.toHaveBeenCalled();
  });

  it("refuses revs/K for every K above the head (not committed yet), including with no head", async () => {
    okStatus({ head_rev: 5 });
    let r = await call({ action: "delete", device_id: DEV, paths: ["revs/000000000006.gnv"] });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "protected", path: "revs/000000000006.gnv" });
    okStatus({ head_rev: 0 });
    r = await call({ action: "delete", device_id: DEV, paths: ["revs/000000000001.gnv"] });
    expect(r.status).toBe(409);
    expect(H.r2.deleteObjects).not.toHaveBeenCalled();
  });

  it("refuses a pending path that a revision still references", async () => {
    okStatus({ head_rev: 3 });
    queueFrom("vault_revisions", { data: [{ pending_path: PENDING }], error: null });
    const r = await call({ action: "delete", device_id: DEV, paths: [PENDING] });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "protected", path: PENDING });
    expect(tableCalls("vault_revisions")[0].ops).toContainEqual(["eq", "user_id", UID]);
    expect(H.r2.deleteObjects).not.toHaveBeenCalled();
  });

  it("deletes revs below the head, blobs and unreferenced pending objects under <uid>/", async () => {
    okStatus({ head_rev: 5 });
    queueFrom("vault_revisions", { data: [], error: null });
    const r = await call({ action: "delete", device_id: DEV, paths: ["revs/000000000004.gnv", `blobs/${HEX}.gnv`, PENDING] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(H.r2.deleteObjects.mock.calls.flatMap((c) => c[0])).toEqual([
      `${UID}/revs/000000000004.gnv`, `${UID}/blobs/${HEX}.gnv`, `${UID}/${PENDING}`,
    ]);
  });

  it("blobs are deletable with no head yet (head_rev 0)", async () => {
    okStatus({ head_rev: 0 });
    const r = await call({ action: "delete", device_id: DEV, paths: [`blobs/${HEX}.gnv`] });
    expect(r.status).toBe(200);
  });

  it("bad paths are 400; empty / too many paths are 400 bad_paths", async () => {
    let r = await call({ action: "delete", device_id: DEV, paths: ["../x"] });
    expect(r.body).toEqual({ error: "bad_path" });
    for (const paths of [[], undefined, "keys.json", Array.from({ length: 1001 }, () => `blobs/${HEX}.gnv`)]) {
      r = await call({ action: "delete", device_id: DEV, paths });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "bad_paths" });
    }
    expect(H.state.calls).toHaveLength(0);
  });

  it("R2 delete failure is a 500; pending lookup failure is a 500", async () => {
    okStatus({ head_rev: 1 });
    H.r2.deleteObjects.mockRejectedValue(new Error("R2 delete failed"));
    expect((await call({ action: "delete", device_id: DEV, paths: [`blobs/${HEX}.gnv`] })).status).toBe(500);
    okStatus({ head_rev: 1 });
    queueFrom("vault_revisions", { data: null, error: { message: "permission denied" } });
    const r = await call({ action: "delete", device_id: DEV, paths: [PENDING] });
    expect(r.status).toBe(500);
    expect(H.r2.deleteObjects).toHaveBeenCalledTimes(1); // only the first call's attempt
  });
});

// ---------------------------------------------------------------------
describe("promote", () => {
  const row = (r) => queueFrom("vault_revisions", { data: r, error: null });
  const DST = `${UID}/revs/000000000007.gnv`;
  const SRC = `${UID}/${PENDING}`;

  it("copies pending → revs/{rev:012d}.gnv, marks promoted, then deletes the pending object", async () => {
    okStatus();
    row({ rev: 7, device_id: DEV, pending_path: PENDING });
    queueRpc("vault_set_promoted", { data: true, error: null });
    const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(H.state.seq).toEqual([
      "rpc:vault_status",
      `head:${DST}`,
      `copy:${SRC}->${DST}`,
      "rpc:vault_set_promoted",
      `delete:${SRC}`,
    ]);
    expect(rpcCalls("vault_set_promoted")[0].args).toEqual({ p_rev: 7 });
    const [sel] = tableCalls("vault_revisions");
    expect(sel.ops).toContainEqual(["eq", "rev", 7]);
    expect(sel.ops).toContainEqual(["eq", "user_id", UID]);
  });

  // headObject answers per key: { [key]: {size, etag} | null }.
  const heads = (map) => H.r2.headObject.mockImplementation(async (k) => {
    H.state.seq.push(`head:${k}`);
    return map[k] ? { contentType: "", ...map[k] } : null;
  });

  it("refuses when a DIFFERENT object already sits at the destination — never overwrites", async () => {
    for (const srcHead of [{ size: 10, etag: "src" }, { size: 11, etag: "x" }, null]) {
      okStatus();
      row({ rev: 7, device_id: DEV, pending_path: PENDING });
      heads({ [DST]: { size: 10, etag: "x" }, [SRC]: srcHead });
      const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: "exists" });
    }
    // an etag-less destination never counts as "the same object"
    okStatus();
    row({ rev: 7, device_id: DEV, pending_path: PENDING });
    heads({ [DST]: { size: 10, etag: "" }, [SRC]: { size: 10, etag: "" } });
    expect((await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING })).status).toBe(409);

    expect(H.r2.copyObject).not.toHaveBeenCalled();
    expect(rpcCalls("vault_set_promoted")).toHaveLength(0);
    expect(H.r2.deleteObjects).not.toHaveBeenCalled();
  });

  it("retry: destination already holds our copy (same size + etag) → skip copy, mark promoted, delete pending", async () => {
    okStatus();
    row({ rev: 7, device_id: DEV, pending_path: PENDING });
    heads({ [DST]: { size: 10, etag: "abc" }, [SRC]: { size: 10, etag: "abc" } });
    queueRpc("vault_set_promoted", { data: true, error: null });
    const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(H.state.seq).toEqual([
      "rpc:vault_status",
      `head:${DST}`,
      `head:${SRC}`,
      "rpc:vault_set_promoted",
      `delete:${SRC}`,
    ]);
    expect(H.r2.copyObject).not.toHaveBeenCalled();
  });

  it("copy failure → 500, pending_path left in place, pending object kept", async () => {
    okStatus();
    row({ rev: 7, device_id: DEV, pending_path: PENDING });
    H.r2.copyObject.mockRejectedValue(new Error("R2 copy failed"));
    const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
    expect(r.status).toBe(500);
    expect(rpcCalls("vault_set_promoted")).toHaveLength(0);
    expect(H.r2.deleteObjects).not.toHaveBeenCalled();
  });

  it("set_promoted failure → 500 and the pending object is kept", async () => {
    okStatus();
    row({ rev: 7, device_id: DEV, pending_path: PENDING });
    queueRpc("vault_set_promoted", { data: null, error: { message: "boom" } });
    const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
    expect(r.status).toBe(500);
    expect(H.r2.deleteObjects).not.toHaveBeenCalled();
  });

  it("a failed cleanup of the pending object still reports ok (row already points at revs/)", async () => {
    okStatus();
    row({ rev: 7, device_id: DEV, pending_path: PENDING });
    queueRpc("vault_set_promoted", { data: true, error: null });
    H.r2.deleteObjects.mockRejectedValue(new Error("R2 delete failed"));
    const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, pending_left: true });
  });

  it("404 when the revision row does not exist", async () => {
    okStatus();
    row(null);
    const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: "not_found" });
  });

  it("409 not_pending when pending_path differs or was already cleared", async () => {
    for (const pending_path of [null, "revs/pending-11111111-1111-4111-8111-111111111111.gnv"]) {
      okStatus();
      row({ rev: 7, device_id: DEV, pending_path });
      const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: "not_pending" });
    }
    expect(H.r2.headObject).not.toHaveBeenCalled();
  });

  it("409 wrong_device when another device committed the revision", async () => {
    okStatus();
    row({ rev: 7, device_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", pending_path: PENDING });
    const r = await call({ action: "promote", device_id: DEV, rev: 7, pending: PENDING });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "wrong_device" });
    expect(H.r2.copyObject).not.toHaveBeenCalled();
  });

  it("validates rev and pending before any call", async () => {
    for (const rev of [0, -1, 1.5, "7", null, 2 ** 60]) {
      const r = await call({ action: "promote", device_id: DEV, rev, pending: PENDING });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "bad_rev" });
    }
    for (const pending of ["revs/000000000007.gnv", `blobs/${HEX}.gnv`, "keys.json", "../x", undefined]) {
      const r = await call({ action: "promote", device_id: DEV, rev: 7, pending });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "bad_path" });
    }
    expect(H.state.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------
describe("wipe", () => {
  it("wipe-needs-confirm: anything but confirm:'WIPE' is a 400 and touches nothing", async () => {
    for (const confirm of [undefined, "wipe", "yes", true]) {
      const r = await call({ action: "wipe", device_id: DEV, confirm });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "confirm_required" });
    }
    expect(H.state.calls).toHaveLength(0);
    expect(H.r2.listObjects).not.toHaveBeenCalled();
  });

  it("wipe-deletes-then-rows: list <uid>/ → deleteObjects → vault_wipe_rows", async () => {
    okStatus({ registered: false });
    H.r2.listObjects.mockImplementation(async (p) => {
      H.state.seq.push(`list:${p}`);
      return [
        { key: `${UID}/keys.json`, size: 1, lastModified: 0 },
        { key: `${UID}/revs/000000000001.gnv`, size: 1, lastModified: 0 },
      ];
    });
    queueRpc("vault_wipe_rows", { data: null, error: null });
    const r = await call({ action: "wipe", confirm: "WIPE" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, deleted: 2 });
    expect(H.state.seq).toEqual([
      "rpc:vault_status",
      `list:${UID}/`,
      `delete:${UID}/keys.json,${UID}/revs/000000000001.gnv`,
      "rpc:vault_wipe_rows",
    ]);
  });

  it("does not need a registered (or any) device, but still needs an approved user", async () => {
    okStatus({ revoked: true, registered: true });
    queueRpc("vault_wipe_rows", { data: null, error: null });
    expect((await call({ action: "wipe", device_id: DEV, confirm: "WIPE" })).status).toBe(200);
    expect(rpcCalls("vault_status")[0].args).toEqual({ p_device: null });

    queueRpc("vault_status", { data: null, error: { message: "vault_not_allowed" } });
    const r = await call({ action: "wipe", confirm: "WIPE" });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "not_allowed" });
    expect(rpcCalls("vault_wipe_rows")).toHaveLength(1);
  });

  it("if any object survives, returns 500 and keeps the rows", async () => {
    okStatus();
    H.r2.listObjects.mockResolvedValue([{ key: `${UID}/keys.json`, size: 1, lastModified: 0 }]);
    H.r2.deleteObjects.mockRejectedValue(new Error("R2 delete failed"));
    const r = await call({ action: "wipe", confirm: "WIPE" });
    expect(r.status).toBe(500);
    expect(rpcCalls("vault_wipe_rows")).toHaveLength(0);
  });

  it("deletes in batches and skips keys outside <uid>/", async () => {
    okStatus();
    const keys = Array.from({ length: 250 }, (_, i) => ({ key: `${UID}/blobs/${String(i).padStart(64, "0")}.gnv`, size: 1, lastModified: 0 }));
    keys.push({ key: `99999999-9999-9999-9999-999999999999/keys.json`, size: 1, lastModified: 0 });
    H.r2.listObjects.mockResolvedValue(keys);
    queueRpc("vault_wipe_rows", { data: null, error: null });
    const r = await call({ action: "wipe", confirm: "WIPE" });
    expect(r.body).toEqual({ ok: true, deleted: 250 });
    const batches = H.r2.deleteObjects.mock.calls.map((c) => c[0]);
    expect(batches.length).toBeGreaterThan(1);
    expect(Math.max(...batches.map((b) => b.length))).toBeLessThanOrEqual(100);
    expect(batches.flat().every((k) => k.startsWith(`${UID}/`))).toBe(true);
  });

  it("a vault_wipe_rows error is a 500", async () => {
    okStatus();
    queueRpc("vault_wipe_rows", { data: null, error: { message: "boom" } });
    expect((await call({ action: "wipe", confirm: "WIPE" })).status).toBe(500);
  });
});

// ---------------------------------------------------------------------
describe("bucket isolation", () => {
  it("uses-vault-bucket-only: makeR2 gets the R2_VAULT_* credentials and bucket gnosis-vault", async () => {
    H.makeR2.mockClear();
    await withEnv({}, async () => {
      okStatus();
      await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: "keys.json" }] });
      okStatus();
      await call({ action: "presign", device_id: DEV, ops: [{ method: "GET", path: "keys.json" }] });
    });
    // built once per isolate, from R2_VAULT_* only
    expect(H.makeR2).toHaveBeenCalledTimes(1);
    const [cfg] = H.makeR2.mock.calls[0];
    expect(cfg).toEqual({ accountId: "acct", accessKeyId: "vault-ak", secretAccessKey: "vault-sk", bucket: "gnosis-vault" });
    expect(cfg.bucket).not.toBe("pbc");
  });
});
