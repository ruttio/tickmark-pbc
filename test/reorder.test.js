import { describe, it, expect } from "vitest";
import { computeReorder } from "../lib/reorder.js";

const mk = (id, category, sort) => ({ id, category, sort });
// two categories interleaved: A1 B1 A2 A3 B2
const base = () => [mk("a1", "A", 0), mk("b1", "B", 1), mk("a2", "A", 2), mk("a3", "A", 3), mk("b2", "B", 4)];
const ids = (order) => order.map((i) => i.id);

describe("computeReorder", () => {
  it("moves an item down within its category and leaves other categories in place", () => {
    const { order, updates } = computeReorder(base(), "A", "a1", 2);
    expect(ids(order)).toEqual(["a2", "b1", "a3", "a1", "b2"]);
    // b1 and b2 keep their sort, only the A slots (0, 2, 3) are rewritten
    expect(updates).toEqual([{ id: "a2", sort: 0 }, { id: "a3", sort: 2 }, { id: "a1", sort: 3 }]);
  });

  it("moves an item up", () => {
    const { order } = computeReorder(base(), "A", "a3", 0);
    expect(ids(order)).toEqual(["a3", "b1", "a1", "a2", "b2"]);
  });

  it("is a no-op when dropped where it started", () => {
    const { order, updates } = computeReorder(base(), "A", "a2", 1);
    expect(updates).toEqual([]);
    expect(ids(order)).toEqual(ids(base()));
  });

  it("clamps an out-of-range target index", () => {
    const { order } = computeReorder(base(), "A", "a1", 99);
    expect(ids(order)).toEqual(["a2", "b1", "a3", "a1", "b2"]);
  });

  it("ignores an unknown id or a single-item category", () => {
    expect(computeReorder(base(), "A", "nope", 0).updates).toEqual([]);
    expect(computeReorder([mk("x", "Z", 0)], "Z", "x", 0).updates).toEqual([]);
  });

  it("renumbers ties and gaps so the saved order is unambiguous", () => {
    const messy = [mk("a", "A", 0), mk("b", "A", 0), mk("c", "A", 7)];
    const { order, updates } = computeReorder(messy, "A", "c", 0);
    expect(ids(order)).toEqual(["c", "a", "b"]);
    expect(updates).toEqual([{ id: "c", sort: 0 }, { id: "a", sort: 1 }, { id: "b", sort: 2 }]);
  });
});
