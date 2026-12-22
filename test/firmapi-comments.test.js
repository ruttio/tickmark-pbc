// The firm can take back its own comments; a client's comment must stay.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = [];
let result = { data: [{ id: "c1" }], error: null };

function chain(table) {
  const q = { table, filters: [] };
  const api = {
    delete: () => { q.op = "delete"; return api; },
    eq: (col, val) => { q.filters.push([col, val]); return api; },
    select: () => { calls.push(q); return Promise.resolve(result); },
  };
  return api;
}

vi.mock("../lib/supabaseClient.js", () => ({
  supabase: { from: (t) => chain(t), auth: { getSession: vi.fn() }, functions: { invoke: vi.fn() } },
  PORTAL_FN_URL: "https://example.test/portal",
  SUPABASE_ANON_KEY: "anon",
}));

const { firmApi } = await import("../lib/portalApi.js");

beforeEach(() => {
  calls.length = 0;
  result = { data: [{ id: "c1" }], error: null };
});

describe("deleting comments", () => {
  it.each([
    ["deleteComment", "item_comments"],
    ["deleteDeliverableComment", "deliverable_comments"],
  ])("%s deletes only a firm-authored row in %s", async (fn, table) => {
    await firmApi[fn]("c1");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ table, op: "delete" });
    expect(calls[0].filters).toEqual([["id", "c1"], ["by", "Firm"]]);
  });

  it("errors when nothing was deleted (a client's comment, or already gone)", async () => {
    result = { data: [], error: null };
    await expect(firmApi.deleteComment("client-msg")).rejects.toThrow(/สำนักงาน/);
  });

  it("passes a database error through", async () => {
    result = { data: null, error: new Error("rls") };
    await expect(firmApi.deleteDeliverableComment("c1")).rejects.toThrow("rls");
  });
});
