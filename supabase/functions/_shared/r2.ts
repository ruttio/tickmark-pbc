// =====================================================================
//  pbc bucket client (portal / firmfiles / purge). Env-bound, unchanged API.
//
//  Secrets: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
//  R2_BUCKET (default "pbc").
//
//  The factory lives in r2-core.ts and is re-exported here for existing
//  callers. Importing THIS module builds the pbc client at load time from the
//  env above, so the vault function must never import it — it imports
//  makeR2 from r2-core.ts instead (test/r2-isolation.test.js).
// =====================================================================
import { makeR2 } from "./r2-core.ts";

export { makeR2 };
export type { R2Config } from "./r2-core.ts";

// ---- pbc bucket (portal / firmfiles / purge): env-bound, unchanged API ----
const pbc = makeR2({
  accountId: Deno.env.get("R2_ACCOUNT_ID")!,
  accessKeyId: Deno.env.get("R2_ACCESS_KEY_ID")!,
  secretAccessKey: Deno.env.get("R2_SECRET_ACCESS_KEY")!,
  bucket: Deno.env.get("R2_BUCKET") || "pbc",
});

export const presignGet = pbc.presignGet;
export const presignPut = pbc.presignPut;
export const headObject = pbc.headObject;
export const deleteObjects = pbc.deleteObjects;
export const bucketUsage = pbc.bucketUsage;
export const uploadObject = pbc.uploadObject;
// Whole-bucket listing, as before (no prefix).
export const listObjects = (): ReturnType<typeof pbc.listObjects> => pbc.listObjects();
