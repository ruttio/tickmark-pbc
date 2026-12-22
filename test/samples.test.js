// Sample documents (audit portals) — the mapping layer the firm and client
// UIs both read. See supabase/migrations/20261222000000_sample_documents.sql.
import { describe, expect, it } from "vitest";
import { mapDeliverable, mapPeriod } from "../lib/portalApi.js";

describe("sample documents mapping", () => {
  it("a deliverable row without a kind (pre-migration) reads as a bookkeeping deliverable", () => {
    expect(mapDeliverable({ id: "D1", title: "ภ.พ.30", status: "delivered" }).kind).toBe("deliverable");
  });

  it("kind 'sample' survives mapping; anything unknown falls back to deliverable", () => {
    expect(mapDeliverable({ id: "S1", title: "x", status: "draft", kind: "sample" }).kind).toBe("sample");
    expect(mapDeliverable({ id: "X1", title: "x", status: "draft", kind: "weird" }).kind).toBe("deliverable");
  });

  it("a period's sample tab is off unless samples_enabled is true", () => {
    expect(mapPeriod({ id: "P1", period_key: "phase-0001" }).samplesEnabled).toBe(false);
    expect(mapPeriod({ id: "P1", period_key: "phase-0001", samples_enabled: true }).samplesEnabled).toBe(true);
  });
});
