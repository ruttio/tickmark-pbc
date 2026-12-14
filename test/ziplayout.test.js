import { describe, it, expect } from "vitest";
import { zipEntryPath, uniquePath, byteLen, safeName, MAX_ENTRY_BYTES } from "../lib/zipLayout.js";

describe("zipEntryPath", () => {
  it("prefixes the category folder and the file with their portal order", () => {
    expect(zipEntryPath({ catNo: 2, category: "สินค้าคงเหลือ", prefix: "03", name: "ทะเบียน.xlsx" }))
      .toBe("02_สินค้าคงเหลือ/03_ทะเบียน.xlsx");
  });

  it("keeps a sub-folder (folder upload) under the category", () => {
    expect(zipEntryPath({ catNo: 1, category: "ข้อมูลทั่วไป", subfolder: "รูป/ก่อน", prefix: "01", name: "a.jpg" }))
      .toBe("01_ข้อมูลทั่วไป/รูป/ก่อน/01_a.jpg");
  });

  it("sorts alphabetically in the same order as the portal (10 after 02)", () => {
    const cats = Array.from({ length: 12 }, (_, i) => zipEntryPath({ catNo: i + 1, category: "x", prefix: "01", name: "f" }));
    expect([...cats].sort()).toEqual(cats);
  });

  it("never produces an entry name Windows Explorer rejects (>= 260 bytes)", () => {
    // the real failing name: 269 bytes in the old export
    const long = "21_7.3 รายการรหัสพนักงานพร้อมรายการรหัสพนักงานเข้า-ออกระหว่างงวด.xlsx".repeat(3);
    const p = zipEntryPath({ catNo: 7, category: "ผลประโยชน์พนักงานและเงินเดือน", prefix: "01", name: long });
    expect(byteLen(p)).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
    expect(p.endsWith(".xlsx")).toBe(true);
    // not cut mid-character
    expect(p).not.toContain("�");
  });

  it("caps long category and sub-folder names too", () => {
    const p = zipEntryPath({ catNo: 1, category: "ก".repeat(200), subfolder: "ข".repeat(200) + "/" + "ค".repeat(200), prefix: "01", name: "ง".repeat(200) + ".pdf" });
    expect(byteLen(p)).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
  });

  it("strips characters and trailing dots Windows forbids", () => {
    expect(safeName('a:b*c?.')).toBe("a_b_c_");
    expect(safeName("CO., LTD.")).toBe("CO., LTD");
  });
});

describe("uniquePath", () => {
  it("numbers a second file that would overwrite the first", () => {
    const taken = new Set();
    expect(uniquePath("a/01_x.pdf", taken)).toBe("a/01_x.pdf");
    expect(uniquePath("a/01_x.pdf", taken)).toBe("a/01_x (2).pdf");
    expect(uniquePath("a/01_x.pdf", taken)).toBe("a/01_x (3).pdf");
  });
});

import { zipFileName } from "../lib/zipLayout.js";

describe("zipFileName", () => {
  it("names company, phase and download mode", () => {
    expect(zipFileName({ client: "CGI MOTOR 2023 CO., LTD.", phase: "การนับสินค้าคงเหลือประจำปี 2569", onlyNew: false }))
      .toBe("PBC_CGI MOTOR 2023 CO., LTD_การนับสินค้าคงเหลือประจำปี 2569_ทั้งหมด.zip");
    expect(zipFileName({ client: "ACME", phase: "Planning", onlyNew: true }))
      .toBe("PBC_ACME_Planning_เฉพาะที่ยังไม่ได้โหลด.zip");
  });

  it("omits the phase for a single-period portal", () => {
    expect(zipFileName({ client: "ACME", phase: "", onlyNew: false })).toBe("PBC_ACME_ทั้งหมด.zip");
    expect(zipFileName({ client: "ACME", phase: undefined, onlyNew: false })).toBe("PBC_ACME_ทั้งหมด.zip");
  });

  it("strips characters Windows forbids and keeps the name a sane length", () => {
    const n = zipFileName({ client: 'A/B:C*"?', phase: "ก".repeat(300), onlyNew: false });
    expect(n).not.toMatch(/[\\/:*?"<>|]/);
    expect(n.length).toBeLessThan(140);
  });
});
