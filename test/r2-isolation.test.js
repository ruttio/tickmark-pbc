// Isolation + behaviour tests for supabase/functions/_shared/r2.ts.
// The vault (bucket gnosis-vault, R2_VAULT_* credentials) must never share a
// client, bucket or credentials with the pbc bucket used by portal/firmfiles/purge.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const abs = (p) => resolve(process.cwd(), p);
const read = (p) => readFileSync(abs(p), "utf8");

const { calls, nextResponse } = vi.hoisted(() => ({ calls: [], nextResponse: { fn: null } }));

vi.mock("https://esm.sh/aws4fetch@1.0.20", () => ({
  AwsClient: class {
    constructor(cfg) { this.cfg = cfg; }
    async sign(url, init) { return { url: `${url}&SIGNED` + (init?.method ? `&m=${init.method}` : "") }; }
    async fetch(url, init) {
      calls.push({ url: String(url), init: init || {}, cfg: this.cfg });
      return nextResponse.fn ? nextResponse.fn(String(url), init) : new Response("", { status: 200 });
    }
  },
}));

vi.stubGlobal("Deno", {
  env: { get: (k) => ({ R2_ACCOUNT_ID: "acct", R2_ACCESS_KEY_ID: "pbc-ak", R2_SECRET_ACCESS_KEY: "pbc-sk" })[k] },
});

describe("source isolation", () => {
  for (const f of ["purge", "portal", "firmfiles"]) {
    it(`${f}/index.ts does not reference R2_VAULT_`, () => {
      expect(read(`supabase/functions/${f}/index.ts`)).not.toContain("R2_VAULT_");
    });
  }

  describe("vault/index.ts", () => {
    const p = "supabase/functions/vault/index.ts";
    const src = () => read(p);

    it("exists", () => {
      expect(existsSync(abs(p))).toBe(true);
    });

    it("never names the pbc bucket or the pbc secrets", () => {
      // Any quoted bucket name "pbc" / 'pbc' / `pbc` is a red flag.
      expect(src()).not.toMatch(/["'`]pbc["'`]/);
      expect(src()).not.toMatch(/\bR2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|BUCKET)\b/);
    });

    it("never imports _shared/r2.ts in any form (it builds the pbc client at load)", () => {
      const s = src();
      // static import / import-for-side-effects / dynamic import / re-export
      expect(s).not.toMatch(/_shared\/r2(?:\.ts)?["'`]/);
    });

    it("imports exactly { makeR2 } from _shared/r2-core.ts and nothing else from it", () => {
      const s = src();
      const coreSpec = String.raw`["'][^"']*_shared\/r2-core(?:\.ts)?["']`;
      const imports = [...s.matchAll(new RegExp(String.raw`import\s+([^;]*?)\s*from\s*${coreSpec}`, "g"))];
      expect(imports.length).toBe(1);
      expect(imports[0][1].trim()).toMatch(/^\{\s*makeR2\s*\}$/);
      expect(s).not.toMatch(new RegExp(String.raw`import\s*\(\s*${coreSpec}`));
      expect(s).not.toMatch(new RegExp(String.raw`export\s[^;]*from\s*${coreSpec}`));
    });
  });

  it("r2-core.ts defines makeR2 and reads no env (nothing runs at module load)", () => {
    const core = read("supabase/functions/_shared/r2-core.ts");
    expect(core).toMatch(/export function makeR2\b/);
    expect(core).not.toMatch(/Deno\.env/);
    expect(core).not.toMatch(/^(const|let|var)\s+\w+\s*=\s*makeR2\(/m);
  });

  it("r2.ts re-exports makeR2 from r2-core.ts and keeps the pbc exports", () => {
    const r2 = read("supabase/functions/_shared/r2.ts");
    expect(r2).toMatch(/import\s*\{\s*makeR2\s*\}\s*from\s*["']\.\/r2-core\.ts["']/);
    expect(r2).toMatch(/export\s*\{\s*makeR2\s*\}/);
    for (const name of ["presignGet", "presignPut", "headObject", "deleteObjects", "bucketUsage", "uploadObject", "listObjects"]) {
      expect(r2).toMatch(new RegExp(String.raw`export const ${name}\b`));
    }
  });
});

describe("makeR2 factory", () => {
  let r2;
  beforeEach(async () => {
    calls.length = 0;
    nextResponse.fn = null;
    r2 = await import("../supabase/functions/_shared/r2.ts");
  });

  const vault = () => r2.makeR2({ accountId: "vacct", accessKeyId: "v-ak", secretAccessKey: "v-sk", bucket: "gnosis-vault" });

  it("uses its own bucket, account and credentials", async () => {
    const v = vault();
    expect(Object.keys(v)).toEqual(expect.arrayContaining(["presignGet", "presignPut", "listObjects", "deleteObjects", "copyObject"]));
    const url = await v.presignGet("a/b c.bin", 60);
    expect(url).toContain("https://vacct.r2.cloudflarestorage.com/gnosis-vault/a/b%20c.bin");
    expect(url).toContain("X-Amz-Expires=60");
    await v.deleteObjects(["k1"]);
    expect(calls[0].cfg.accessKeyId).toBe("v-ak");
    expect(calls[0].url).toContain("/gnosis-vault/k1");
  });

  it("module-level exports stay on the pbc env bucket", async () => {
    const url = await r2.presignPut("x.pdf", 30);
    expect(url).toContain("https://acct.r2.cloudflarestorage.com/pbc/x.pdf");
    await r2.deleteObjects(["x.pdf"]);
    expect(calls[0].cfg.accessKeyId).toBe("pbc-ak");
  });

  it("listObjects(prefix) passes the prefix query; module-level listObjects() does not", async () => {
    nextResponse.fn = () => new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
    await vault().listObjects("blobs/");
    expect(new URL(calls[0].url).searchParams.get("prefix")).toBe("blobs/");
    await r2.listObjects();
    expect(new URL(calls[1].url).searchParams.has("prefix")).toBe(false);
  });

  it("listObjects follows continuation tokens and unescapes keys", async () => {
    const pages = [
      "<ListBucketResult><Contents><Key>a&amp;lt;b</Key><Size>3</Size><LastModified>2026-12-15T00:00:00.000Z</LastModified></Contents>"
        + "<IsTruncated>true</IsTruncated><NextContinuationToken>t&amp;1</NextContinuationToken></ListBucketResult>",
      "<ListBucketResult><Contents><Key>c</Key><Size>4</Size></Contents><IsTruncated>false</IsTruncated></ListBucketResult>",
    ];
    nextResponse.fn = () => new Response(pages.shift());
    const out = await vault().listObjects("p/");
    expect(out).toEqual([
      { key: "a&lt;b", size: 3, lastModified: Date.parse("2026-12-15T00:00:00.000Z") },
      { key: "c", size: 4, lastModified: 0 },
    ]);
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1].url).searchParams.get("continuation-token")).toBe("t&1");
  });

  it("listPage makes ONE request with prefix, start-after and max-keys and reports truncation", async () => {
    nextResponse.fn = () => new Response(
      "<ListBucketResult><Contents><Key>u/revs/000000000002.gnv</Key><Size>9</Size>"
        + "<LastModified>2026-12-15T00:00:00.000Z</LastModified></Contents>"
        + "<IsTruncated>true</IsTruncated><NextContinuationToken>tok</NextContinuationToken></ListBucketResult>",
    );
    const page = await vault().listPage("u/revs/", "u/revs/000000000001.gnv", 1000);
    expect(calls).toHaveLength(1);
    const q = new URL(calls[0].url).searchParams;
    expect(q.get("list-type")).toBe("2");
    expect(q.get("prefix")).toBe("u/revs/");
    expect(q.get("start-after")).toBe("u/revs/000000000001.gnv");
    expect(q.get("max-keys")).toBe("1000");
    expect(q.has("continuation-token")).toBe(false);
    expect(page).toEqual({
      objects: [{ key: "u/revs/000000000002.gnv", size: 9, lastModified: Date.parse("2026-12-15T00:00:00.000Z") }],
      truncated: true,
    });

    calls.length = 0;
    nextResponse.fn = () => new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
    expect(await vault().listPage("u/blobs/", undefined, 5000)).toEqual({ objects: [], truncated: false });
    const q2 = new URL(calls[0].url).searchParams;
    expect(q2.has("start-after")).toBe(false);
    expect(q2.get("max-keys")).toBe("1000");

    nextResponse.fn = () => new Response("", { status: 500 });
    await expect(vault().listPage("u/")).rejects.toThrow(/R2 list failed/);
  });

  it("deleteObjects still throws when an object survives", async () => {
    nextResponse.fn = () => new Response("", { status: 500 });
    await expect(r2.deleteObjects(["a"])).rejects.toThrow(/R2 delete failed/);
  });

  it("copyObject PUTs with x-amz-copy-source and throws on non-2xx", async () => {
    await vault().copyObject("src dir/a.bin", "dst/b.bin");
    expect(calls[0].init.method).toBe("PUT");
    expect(calls[0].url).toContain("/gnosis-vault/dst/b.bin");
    expect(calls[0].init.headers["x-amz-copy-source"]).toBe("/gnosis-vault/src%20dir/a.bin");
    nextResponse.fn = () => new Response("", { status: 404 });
    await expect(vault().copyObject("a", "b")).rejects.toThrow(/copy/i);
  });

  it("copyObject throws when R2 answers 200 with an <Error> body", async () => {
    nextResponse.fn = () => new Response(
      '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>InternalError</Code><Message>We encountered an internal error.</Message></Error>',
      { status: 200 },
    );
    await expect(vault().copyObject("a", "b")).rejects.toThrow(/copy.*InternalError/i);
    nextResponse.fn = () => new Response('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>', { status: 200 });
    await expect(vault().copyObject("a", "b")).resolves.toBeUndefined();
  });
});
