// Shared per-item comment thread — used by BOTH the firm Drawer and the client
// row. Presentation only + self-contained inline styles (no tk-/nv- coupling);
// the parent loads `comments` and handles `onSend`.
import React, { useState } from "react";

function fmtWhen(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleString(undefined, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

const S = {
  list: { display: "flex", flexDirection: "column", gap: 8, maxHeight: 260, overflowY: "auto", padding: "2px 0" },
  empty: { color: "#94A3B8", fontSize: 13, textAlign: "center", padding: "14px 8px" },
  row: { display: "flex" },
  bubble: { maxWidth: "82%", borderRadius: 12, padding: "7px 11px", fontSize: 13, lineHeight: 1.45 },
  mine: { background: "rgba(18,179,154,.12)", color: "#0F172A", borderBottomRightRadius: 3 },
  theirs: { background: "#F1F5F9", color: "#0F172A", borderBottomLeftRadius: 3 },
  meta: { fontSize: 10.5, color: "#64748B", marginBottom: 2, fontWeight: 600 },
  body: { whiteSpace: "pre-wrap", wordBreak: "break-word" },
  metaRow: { display: "flex", alignItems: "baseline", gap: 10 },
  del: {
    marginLeft: "auto", border: 0, background: "none", padding: 0, fontSize: 10.5, fontWeight: 600,
    color: "#64748B", cursor: "pointer", fontFamily: "inherit",
  },
  delBar: { display: "flex", gap: 12, alignItems: "center", marginTop: 6, paddingTop: 6, borderTop: "1px solid rgba(15,23,42,.08)", fontSize: 11.5 },
  delAsk: { color: "#64748B", marginRight: "auto" },
  delBtn: { border: 0, background: "none", padding: 0, fontSize: 11.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", color: "#64748B" },
  inputRow: { display: "flex", gap: 8, marginTop: 10, alignItems: "flex-end" },
  input: {
    flex: 1, resize: "none", border: "1px solid #E5E7EB", borderRadius: 10, padding: "9px 11px",
    fontSize: 13, fontFamily: "inherit", lineHeight: 1.4, maxHeight: 120, minHeight: 38, outline: "none",
  },
  send: {
    flex: "none", border: 0, background: "#12B39A", color: "#fff", borderRadius: 10,
    padding: "0 16px", height: 38, fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit",
  },
};

// Copy kept inline (this component stays self-contained, no i18n import) so the
// firm bundle that also uses it carries no client-portal dictionary. `lang`
// defaults to Thai, which is what every firm-side caller wants.
const TX = {
  th: { loading: "กำลังโหลด…", empty: "ยังไม่มีความคิดเห็น — เริ่มพูดคุยเกี่ยวกับรายการนี้ได้เลย",
    firm: "สำนักงาน", client: "ลูกค้า", placeholder: "พิมพ์ข้อความ… (Enter เพื่อส่ง)", send: "ส่ง",
    del: "ลบ", delAsk: "ลบข้อความนี้? ลูกค้าจะไม่เห็นอีก", delYes: "ลบ", delNo: "ยกเลิก", deleting: "กำลังลบ…" },
  en: { loading: "Loading…", empty: "No comments yet — start the conversation about this item.",
    firm: "Firm", client: "Client", placeholder: "Type a message… (Enter to send)", send: "Send",
    del: "Delete", delAsk: "Delete this message? The client will no longer see it.", delYes: "Delete", delNo: "Cancel", deleting: "Deleting…" },
};

// comments: [{ id, by:'Firm'|'Client', author, body, at }] · meSide: which side "I" am.
// onDelete(id) (optional, firm side only) puts "ลบ" on the firm's own messages,
// confirmed inline (no window.confirm: embedded webviews don't support it).
// Client messages never get it.
export function CommentThread({ comments = [], onSend, onDelete, busy, meSide = "Firm", loading, lang = "th" }) {
  const tx = TX[lang] || TX.th;
  const [draft, setDraft] = useState("");
  const [askId, setAskId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const canDelete = (c) => !!onDelete && meSide === "Firm" && c.by === "Firm";
  const doDelete = async (id) => {
    setDeletingId(id);
    try { await onDelete(id); } finally { setDeletingId(null); setAskId(null); }
  };
  const send = () => {
    const t = draft.trim();
    if (!t || busy) return;
    onSend(t);
    setDraft("");
  };
  return (
    <div>
      <div style={S.list}>
        {loading ? (
          <div style={S.empty}>{tx.loading}</div>
        ) : comments.length === 0 ? (
          <div style={S.empty}>{tx.empty}</div>
        ) : (
          comments.map((c) => {
            const mine = c.by === meSide;
            const who = c.by === "Firm" ? (c.author || tx.firm) : tx.client;
            return (
              <div key={c.id} style={{ ...S.row, justifyContent: mine ? "flex-end" : "flex-start" }}>
                <div style={{ ...S.bubble, ...(mine ? S.mine : S.theirs) }}>
                  <div style={{ ...S.meta, ...S.metaRow }}>
                    <span>{who} · {fmtWhen(c.at)}</span>
                    {canDelete(c) && askId !== c.id && (
                      <button type="button" style={S.del} disabled={!!deletingId}
                        onClick={() => setAskId(c.id)}>{tx.del}</button>
                    )}
                  </div>
                  <div style={S.body}>{c.body}</div>
                  {askId === c.id && (
                    <div style={S.delBar}>
                      {deletingId === c.id ? (
                        <span style={S.delAsk}>{tx.deleting}</span>
                      ) : (
                        <>
                          <span style={S.delAsk}>{tx.delAsk}</span>
                          <button type="button" style={S.delBtn} onClick={() => setAskId(null)}>{tx.delNo}</button>
                          <button type="button" style={{ ...S.delBtn, color: "#EF4444" }} onClick={() => doDelete(c.id)}>{tx.delYes}</button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
      <div style={S.inputRow}>
        <textarea
          style={S.input}
          rows={1}
          value={draft}
          placeholder={tx.placeholder}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
        />
        <button style={{ ...S.send, opacity: busy || !draft.trim() ? 0.5 : 1 }} disabled={busy || !draft.trim()} onClick={send}>{tx.send}</button>
      </div>
    </div>
  );
}
