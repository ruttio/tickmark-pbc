// "Downloaded" must be tracked per firm user. Regression for: staff A zips
// everything, staff B then asks for "only files not yet downloaded" and gets
// "nothing new" because the flag was one shared column on item_files.
import { beforeEach, describe, expect, it, vi } from "vitest";

const upsert = vi.fn();
const update = vi.fn();
const getSession = vi.fn();

const from = vi.fn((table) => ({
  upsert: (rows, opts) => upsert(table, rows, opts),
  update: (patch) => ({ in: (col, ids) => update(table, patch, col, ids) }),
  select: () => ({ order: () => Promise.resolve({ data: [], error: null }) }),
}));

vi.mock("../lib/supabaseClient.js", () => ({
  supabase: { from: (t) => from(t), auth: { getSession: () => getSession() }, functions: { invoke: vi.fn() } },
  PORTAL_FN_URL: "https://example.test/portal",
  SUPABASE_ANON_KEY: "anon",
}));

const { firmApi } = await import("../lib/portalApi.js");

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ data: { session: { user: { id: "user-b" } } } });
  upsert.mockResolvedValue({ error: null });
  update.mockResolvedValue({ error: null });
});

describe("markFilesDownloaded", () => {
  it("records the download against the signed-in user, one row per file", async () => {
    await firmApi.markFilesDownloaded(["f1", "f2"]);

    expect(upsert).toHaveBeenCalledTimes(1);
    const [table, rows, opts] = upsert.mock.calls[0];
    expect(table).toBe("item_file_downloads");
    expect(rows.map((r) => [r.file_id, r.user_id])).toEqual([["f1", "user-b"], ["f2", "user-b"]]);
    expect(opts).toMatchObject({ onConflict: "file_id,user_id" });
  });

  it("still stamps the shared item_files column (analytics first-view)", async () => {
    await firmApi.markFilesDownloaded(["f1"]);
    expect(update).toHaveBeenCalledWith("item_files", expect.objectContaining({ firm_downloaded_at: expect.any(String) }), "id", ["f1"]);
  });

  it("does nothing for an empty list", async () => {
    await firmApi.markFilesDownloaded([]);
    expect(upsert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses to record anything when nobody is signed in", async () => {
    getSession.mockResolvedValue({ data: { session: null } });
    await expect(firmApi.markFilesDownloaded(["f1"])).rejects.toThrow(/sign/i);
    expect(upsert).not.toHaveBeenCalled();
  });
});
