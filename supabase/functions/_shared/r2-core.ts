// =====================================================================
//  Cloudflare R2 client factory (S3-compatible) — presigned URLs, head,
//  list, copy, delete. Files live in R2, not Supabase Storage. Credentials
//  stay server-side.
//
//  makeR2({accountId, accessKeyId, secretAccessKey, bucket}) builds a client
//  bound to ONE bucket and ONE credential pair. This module reads NO env and
//  builds NO client at load time, so importing it can never fail or pull in
//  another bucket's credentials. Two clients exist:
//    - pbc: built in r2.ts (module-level exports used by portal / firmfiles /
//      purge) from R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
//      R2_BUCKET (default "pbc").
//    - vault: built in functions/vault/index.ts (Gnosis sync) from
//      R2_ACCOUNT_ID (shared), R2_VAULT_ACCESS_KEY_ID,
//      R2_VAULT_SECRET_ACCESS_KEY, R2_VAULT_BUCKET (default "gnosis-vault").
//  The vault imports only makeR2 from THIS file, never r2.ts
//  (test/r2-isolation.test.js enforces both directions).
// =====================================================================
import { AwsClient } from "https://esm.sh/aws4fetch@1.0.20";

export type R2Config = { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string };

// RFC 5987 / RFC 6266 Content-Disposition. `filename*=UTF-8''…` is what
// carries Thai filenames — the plain `filename=` fallback is ASCII-only, so
// without the starred form a browser that ignores it would land on mojibake.
// Quotes and backslashes are stripped from the fallback rather than escaped:
// it is a last resort for old clients, and a broken quote there breaks the
// whole header.
function contentDisposition(disposition: string, filename?: string): string {
  if (!filename) return disposition;
  const ascii = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "");
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

// Factory: every client carries its OWN credentials + bucket. r2.ts builds the
// pbc client from the R2_* env; vault/index.ts builds a separate one from
// R2_VAULT_* so the two can never read or write each other's bucket.
export function makeR2(cfg: R2Config) {
  const ENDPOINT = `https://${cfg.accountId}.r2.cloudflarestorage.com/${cfg.bucket}`;
  const aws = new AwsClient({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: "auto",
    service: "s3",
  });
  const objUrl = (key: string) =>
    `${ENDPOINT}/${key.split("/").map(encodeURIComponent).join("/")}`;

  // Presigned GET (download), valid for `expiresIn` seconds.
  // opts.disposition ("inline" | "attachment") + opts.contentType are baked into
  // the signed query (S3 response-* overrides) so the browser can render a PDF /
  // image in-page instead of forcing a download.
  //
  // opts.filename sets the name the browser saves under. Without it the browser
  // falls back to the last segment of the object key, which in this bucket is a
  // storage path like `1784625369175_TB_for_LB_25.xlsx` — the upload timestamp
  // we prepend to keep keys unique. That leaked into the firm's own archives,
  // and worse, back into the portal when a downloaded file was re-uploaded as a
  // correction. Offline archiving is this product's retention story, so the
  // name a file lands under is not cosmetic.
  async function presignGet(
    key: string,
    expiresIn = 120,
    opts: { disposition?: string; contentType?: string; filename?: string } = {},
  ): Promise<string> {
    const u = new URL(objUrl(key));
    u.searchParams.set("X-Amz-Expires", String(expiresIn));
    const disposition = opts.disposition || (opts.filename ? "attachment" : "");
    if (disposition) {
      u.searchParams.set("response-content-disposition", contentDisposition(disposition, opts.filename));
    }
    if (opts.contentType) u.searchParams.set("response-content-type", opts.contentType);
    const signed = await aws.sign(u.toString(), { method: "GET", aws: { signQuery: true } });
    return signed.url;
  }

  // Presigned PUT (upload) — the browser PUTs the file bytes to this URL.
  async function presignPut(key: string, expiresIn = 600): Promise<string> {
    const u = new URL(objUrl(key));
    u.searchParams.set("X-Amz-Expires", String(expiresIn));
    const signed = await aws.sign(u.toString(), { method: "PUT", aws: { signQuery: true } });
    return signed.url;
  }

  // HEAD an object → its REAL size / content-type / etag (checksum). null if absent.
  // Used to verify a client actually uploaded, and to trust server-side metadata
  // instead of client-declared values.
  async function headObject(
    key: string,
  ): Promise<{ size: number; contentType: string; etag: string } | null> {
    const res = await aws.fetch(objUrl(key), { method: "HEAD" });
    if (!res.ok) { await res.body?.cancel?.(); return null; }
    return {
      size: Number(res.headers.get("content-length") || 0),
      contentType: res.headers.get("content-type") || "",
      etag: (res.headers.get("etag") || "").replace(/"/g, ""),
    };
  }

  // Delete objects (signed request, server-side). Throws if ANY object survives:
  // callers delete the DB rows that hold storage_path right after this, and those
  // rows are the only record an object exists — a silent failure here orphans the
  // object in the bucket forever. 404 counts as success (S3 delete is idempotent).
  async function deleteObjects(keys: string[]): Promise<void> {
    const failed: string[] = [];
    await Promise.all(keys.map(async (k) => {
      const res = await aws.fetch(objUrl(k), { method: "DELETE" });
      await res.body?.cancel?.();
      if (!res.ok && res.status !== 404) failed.push(`${k} (${res.status})`);
    }));
    if (failed.length) {
      throw new Error(`R2 delete failed for ${failed.length}/${keys.length} object(s): ${failed.join(", ")}`);
    }
  }

  type R2Object = { key: string; size: number; lastModified: number };
  // XML-unescape a key. `&amp;` goes LAST so a key that literally contains
  // "&lt;" (sent as "&amp;lt;") is not decoded twice.
  const unxml = (s: string) =>
    s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

  // One ListObjectsV2 request. Returns the page's objects (key order), whether
  // more remain, and the continuation token for the next page.
  async function listRequest(params: Record<string, string>): Promise<{ objects: R2Object[]; truncated: boolean; token?: string }> {
    const u = new URL(`${ENDPOINT}/`);
    u.searchParams.set("list-type", "2");
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const res = await aws.fetch(u.toString(), { method: "GET" });
    if (!res.ok) throw new Error(`R2 list failed (${res.status})`);
    const xml = await res.text();
    const objects: R2Object[] = [];
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const c = m[1];
      const key = c.match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
      if (!key) continue;
      objects.push({
        key: unxml(key),
        size: Number(c.match(/<Size>(\d+)<\/Size>/)?.[1] || 0),
        lastModified: Date.parse(c.match(/<LastModified>([^<]+)<\/LastModified>/)?.[1] || "") || 0,
      });
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const token = truncated
      ? xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1]?.replace(/&amp;/g, "&")
      : undefined;
    return { objects, truncated, token };
  }

  // ONE page of keys under `prefix` that sort strictly after `startAfter`
  // (ListObjectsV2 start-after), at most `maxKeys` (≤ 1000). One R2 request
  // per call, so callers can page through a large prefix with a key cursor.
  async function listPage(
    prefix: string,
    startAfter?: string,
    maxKeys = 1000,
  ): Promise<{ objects: R2Object[]; truncated: boolean }> {
    const params: Record<string, string> = {
      prefix,
      "max-keys": String(Math.max(1, Math.min(1000, Math.floor(maxKeys)))),
    };
    if (startAfter) params["start-after"] = startAfter;
    const { objects, truncated } = await listRequest(params);
    return { objects, truncated };
  }

  // Every object in this client's bucket whose key starts with `prefix` (all
  // objects when omitted), with key + size + last-modified, in key order. Same
  // paginated ListObjectsV2 as bucketUsage, but keeps the keys so callers can
  // reconcile the bucket against the DB. It follows every continuation page
  // and returns them all at once.
  //   - pbc: the module-level listObjects() passes no prefix → EVERY firm's
  //     objects (shared bucket).
  //   - vault: always called with "{uid}/…" so one user only sees their own.
  async function listObjects(prefix?: string): Promise<R2Object[]> {
    const out: R2Object[] = [];
    let token: string | undefined;
    do {
      const params: Record<string, string> = { "max-keys": "1000" };
      if (prefix) params.prefix = prefix;
      if (token) params["continuation-token"] = token;
      const page = await listRequest(params);
      out.push(...page.objects);
      token = page.token;
    } while (token);
    return out;
  }

  // Total stored bytes + object count for the whole bucket (shared across all
  // firms). S3 ListObjectsV2, paginated. Used for the "bucket overall" figure so
  // a firm can see how much of the 10 GB free tier is actually left.
  async function bucketUsage(): Promise<{ bytes: number; count: number }> {
    let bytes = 0, count = 0, token: string | undefined;
    do {
      const u = new URL(`${ENDPOINT}/`);
      u.searchParams.set("list-type", "2");
      u.searchParams.set("max-keys", "1000");
      if (token) u.searchParams.set("continuation-token", token);
      const res = await aws.fetch(u.toString(), { method: "GET" });
      if (!res.ok) throw new Error(`R2 list failed (${res.status})`);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Size>(\d+)<\/Size>/g)) { bytes += Number(m[1]); count++; }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1]?.replace(/&amp;/g, "&")
        : undefined;
    } while (token);
    return { bytes, count };
  }

  // Upload bytes server-side (used by the one-time migration).
  async function uploadObject(key: string, body: ArrayBuffer | Uint8Array | Blob, contentType?: string): Promise<void> {
    const res = await aws.fetch(objUrl(key), {
      method: "PUT",
      body,
      headers: contentType ? { "Content-Type": contentType } : {},
    });
    if (!res.ok) throw new Error(`R2 put ${key} failed (${res.status})`);
  }

  // Server-side copy inside the bucket (S3 CopyObject). Throws on non-2xx, and
  // also on a 200 whose body is an <Error> document: S3 CopyObject may fail
  // after it has already sent the 200 status line, and then reports the error
  // only in the body. The vault's promote treats a resolved copy as "the
  // revision object now exists", so that case must throw.
  async function copyObject(srcKey: string, dstKey: string): Promise<void> {
    const res = await aws.fetch(objUrl(dstKey), {
      method: "PUT",
      headers: { "x-amz-copy-source": `/${cfg.bucket}/${srcKey.split("/").map(encodeURIComponent).join("/")}` },
    });
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(`R2 copy ${srcKey} -> ${dstKey} failed (${res.status})`);
    if (/<Error>/.test(text)) {
      const code = text.match(/<Code>([^<]*)<\/Code>/)?.[1] || "unknown";
      throw new Error(`R2 copy ${srcKey} -> ${dstKey} failed (200 with error ${code})`);
    }
  }

  return { presignGet, presignPut, headObject, deleteObjects, listObjects, listPage, bucketUsage, uploadObject, copyObject };
}
