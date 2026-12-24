// Firm-side fields for one request item: a short title, what the list applies
// to, and the documents wanted (one per line). Pasting the usual one-cell text
// "title – scope: (1) … (2) …" fills all three.
import React from "react";
import { splitRequestText, parseDocLines } from "../lib/docList.js";

// value/onChange: { title, scope, docsText }
export const toRequestFields = (it = {}) => ({
  title: it.description || "", scope: it.docScope || "", docsText: (it.docs || []).join("\n"),
});
export const fromRequestFields = (v) => {
  const docs = parseDocLines(v.docsText);
  return { description: v.title.trim(), docs, docScope: docs.length ? v.scope.trim() : "" };
};

export function DocFields({ value, onChange }) {
  const set = (patch) => onChange({ ...value, ...patch });
  const n = parseDocLines(value.docsText).length;
  return (
    <>
      <label className="tk-field"><span>เอกสารที่ต้องส่ง บรรทัดละ 1 อย่าง (ไม่บังคับ){n > 0 && ` · ${n} อย่าง`}</span>
        <textarea rows={Math.min(10, Math.max(4, value.docsText.split("\n").length + 1))} value={value.docsText}
          placeholder={"สัญญาเช่าซื้อหรือใบกำกับภาษีขาย\nใบส่งมอบที่ลูกค้าลงนาม"}
          onChange={(e) => set({ docsText: e.target.value })}
          onBlur={() => set({ docsText: parseDocLines(value.docsText).join("\n") })} /></label>
      {n > 0 && (
        <label className="tk-field"><span>ขอเอกสารต่ออะไร (ไม่บังคับ)</span>
          <input value={value.scope} onChange={(e) => set({ scope: e.target.value })} placeholder="เช่น ต่อ 1 รายการที่เลือก" /></label>
      )}
    </>
  );
}

export function RequestFields({ value, onChange, withDocs, titleLabel = "ชื่อรายการ", placeholder }) {
  const split = withDocs && !value.docsText.trim() ? splitRequestText(value.title) : null;
  const apply = (s) => onChange({ title: s.title, scope: s.scope, docsText: s.docs.join("\n") });
  const onPaste = (e) => {
    if (!withDocs || value.docsText.trim() || value.title.trim()) return;
    const s = splitRequestText(e.clipboardData.getData("text"));
    if (s.docs.length) { e.preventDefault(); apply(s); }
  };
  return (
    <>
      <label className="tk-field"><span>{titleLabel}</span>
        <input value={value.title} onChange={(e) => onChange({ ...value, title: e.target.value })} onPaste={onPaste} placeholder={placeholder} /></label>
      {split?.docs.length > 0 && (
        <button type="button" className="tk-link rq-split" onClick={() => apply(split)}>
          แยกเอกสาร {split.docs.length} อย่างออกจากชื่อ
        </button>
      )}
      {withDocs && <DocFields value={value} onChange={onChange} />}
    </>
  );
}
