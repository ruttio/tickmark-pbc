import { describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as XLSX from "xlsx";
import { splitRequestText, parseDocLines } from "../lib/docList.js";
import { DocRequest } from "../src/DocRequest.jsx";
import { fromRequestFields, toRequestFields } from "../src/RequestFields.jsx";
import { parsePBC, readPBCSheets } from "../pbc-portal.jsx";

const SALES = "รายได้จากการขาย (GL 401110, 401113) ปี 2569 – รายการขายที่เลือก ขอเอกสารต่อ 1 รายการ: (1) สัญญาเช่าซื้อหรือใบกำกับภาษีขาย (2) ใบส่งมอบ ระบุวันที่และเลขเครื่อง (3) ข้อมูลตำแหน่ง GPS";

describe("splitRequestText", () => {
  it("splits one cell into title, scope and documents", () => {
    expect(splitRequestText(SALES)).toEqual({
      title: "รายได้จากการขาย (GL 401110, 401113) ปี 2569",
      scope: "รายการขายที่เลือก ขอเอกสารต่อ 1 รายการ",
      docs: ["สัญญาเช่าซื้อหรือใบกำกับภาษีขาย", "ใบส่งมอบ ระบุวันที่และเลขเครื่อง", "ข้อมูลตำแหน่ง GPS"],
    });
  });

  it("does not cut a title inside a date range", () => {
    const s = splitRequestText("รายการขายระหว่าง 16 ธ.ค. 2569 – 15 ม.ค. 2570 – รายการที่เลือก: (1) ก (2) ข");
    expect(s.title).toBe("รายการขายระหว่าง 16 ธ.ค. 2569 – 15 ม.ค. 2570");
    expect(s.scope).toBe("รายการที่เลือก");
    expect(splitRequestText("ขาย 16 ธ.ค. 2569 – 15 ม.ค. 2570: (1) ก (2) ข")).toMatchObject({ title: "ขาย 16 ธ.ค. 2569 – 15 ม.ค. 2570", scope: "" });
  });

  it("reads a list numbered on separate lines", () => {
    expect(splitRequestText("ค่านายหน้า:\n1. ข้อตกลง\n2. ใบเสร็จ")).toEqual({ title: "ค่านายหน้า", scope: "", docs: ["ข้อตกลง", "ใบเสร็จ"] });
  });

  it("leaves text without a numbered list whole", () => {
    for (const t of ["แฟ้มการนำเข้า (ใบแจ้งหนี้ Bill of Lading)", "งบทดลอง (1) ฉบับ", "Bank statement – ทุกบัญชี", ""]) {
      expect(splitRequestText(t)).toEqual({ title: t, scope: "", docs: [] });
    }
  });
});

describe("parseDocLines", () => {
  it("takes one document per line and drops numbers and bullets", () => {
    expect(parseDocLines("1. สัญญา\n(2) ใบส่งมอบ\n- GPS\n\n  50 ทวิ ")).toEqual(["สัญญา", "ใบส่งมอบ", "GPS", "50 ทวิ"]);
  });
  it("splits a pasted run of (1) (2)", () => {
    expect(parseDocLines("(1) สัญญา (2) ใบส่งมอบ")).toEqual(["สัญญา", "ใบส่งมอบ"]);
  });
});

describe("request fields", () => {
  it("round-trips an item and drops the scope when no documents are left", () => {
    const item = { description: "ก", docScope: "ต่อ 1 รายการ", docs: ["ข", "ค"] };
    expect(fromRequestFields(toRequestFields(item))).toEqual(item);
    expect(fromRequestFields({ title: " ก ", scope: "ต่อ 1 รายการ", docsText: "" })).toEqual({ description: "ก", docs: [], docScope: "" });
  });
});

describe("Excel import", () => {
  const thai = [
    ["PBC"], [],
    [null, "ลำดับ", "กระบวนการ", null, "รายการเอกสารที่ขอ", "วันที่ขอเอกสาร", "วันที่ได้รับเอกสาร", "สถานะ", "หมายเหตุ"], [],
    [null, 1, "ลูกหนี้", 1, SALES, "22 ม.ค. 2570", null, "รอดำเนินการ", "กำหนดส่ง 5 ก.พ. 2570"],
    [null, null, "ลูกหนี้", 2, "งบทดลอง", "22 ม.ค. 2570", null, "ได้รับแล้ว", null],
  ];

  it("reads a sheet with Thai headers and splits the documents", () => {
    const { items } = parsePBC(thai);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ category: "ลูกหนี้", text: "รายได้จากการขาย (GL 401110, 401113) ปี 2569", status: "outstanding" });
    expect(items[0].docs).toHaveLength(3);
    expect(items[1]).toMatchObject({ text: "งบทดลอง", docs: [], status: "accepted" });
  });

  it("finds the header text when it sits in the number column of a merged cell", () => {
    const merged = thai.map((r) => [...r]);
    merged[2][3] = merged[2][4]; merged[2][4] = null;
    expect(parsePBC(merged).items.map((i) => i.text)).toEqual(["รายได้จากการขาย (GL 401110, 401113) ปี 2569", "งบทดลอง"]);
  });

  it("offers every visible sheet that has items", () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["หน้าปก"]]), "ปก");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["No.", "Description", "Status"], [1, "Trial balance", ""]]), "สิ้นปี");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(thai), "สุ่มตรวจ");
    const sheets = readPBCSheets(XLSX.read(XLSX.write(wb, { type: "array", bookType: "xlsx" }), { type: "array", cellDates: true }));
    expect(sheets.map((s) => [s.name, s.items.length])).toEqual([["สิ้นปี", 1], ["สุ่มตรวจ", 2]]);
  });
});

describe("DocRequest", () => {
  const props = { docs: ["สัญญา", "ใบส่งมอบ"], scope: "ต่อ 1 รายการ", heading: "เอกสารที่ต้องส่ง 2 อย่าง", showLabel: "ดู", hideLabel: "ซ่อน" };
  const html = (p) => renderToStaticMarkup(React.createElement(DocRequest, { ...props, ...p }));
  it("lists every document, folds after sending, and shows nothing without documents", () => {
    expect(html().match(/<li>/g)).toHaveLength(2);
    expect(html()).toContain("ต่อ 1 รายการ");
    expect(html({ folded: true })).not.toContain("<li>");
    expect(html({ folded: true })).toContain("ดู");
    expect(html({ docs: [] })).toBe("");
  });
});

describe("saving the document list", () => {
  it("sends the columns only when the item has documents", async () => {
    vi.resetModules();
    const inserted = [], updated = [];
    const row = { id: "i1", description: "ก" };
    vi.doMock("../lib/supabaseClient.js", () => ({
      supabase: {
        from: () => ({
          insert: (r) => { inserted.push(r); return { select: () => ({ single: async () => ({ data: row, error: null }) }), then: (f) => f({ error: null }) }; },
          update: (r) => { updated.push(r); return { eq: async () => ({ error: null }) }; },
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { description: "ก", due_date: null } }) }) }),
        }),
        auth: { getSession: vi.fn() }, functions: { invoke: vi.fn() },
      },
      PORTAL_FN_URL: "https://example.test/portal", SUPABASE_ANON_KEY: "anon",
    }));
    const { firmApi, mapItem } = await import("../lib/portalApi.js");
    await firmApi.addItem("e1", { description: "ก" });
    await firmApi.addItem("e1", { description: "ก", docs: ["ข"], docScope: "ต่อ 1" });
    const items = inserted.filter((r) => "description" in r);
    expect(items[0]).not.toHaveProperty("doc_list");
    expect(items[1]).toMatchObject({ doc_list: ["ข"], doc_scope: "ต่อ 1" });
    await firmApi.updateItem("i1", { description: "ก", docs: [], docScope: "" });
    expect(updated[0]).toEqual({ description: "ก", doc_list: [], doc_scope: "" });
    expect(mapItem(row)).toMatchObject({ docs: [], docScope: "" });
    vi.doUnmock("../lib/supabaseClient.js");
  });
});
