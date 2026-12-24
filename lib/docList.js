// A request item can carry a separate list of the documents wanted, so the
// title stays short: "รายได้จากการขาย ปี 2569" + scope + ["สัญญา…", "ใบส่งมอบ…"].
// Firms usually write all of that in one Excel cell; these helpers split it.

const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// Positions of the markers 1, 2, 3 … in order, or [] when there are fewer than
// two (a lone "(1)" is far more likely to be part of a sentence than a list).
function findMarkers(text, markerFor) {
  const found = [];
  let from = 0;
  for (let n = 1; ; n++) {
    const re = markerFor(n);
    re.lastIndex = from;
    const m = re.exec(text);
    if (!m) break;
    found.push({ start: m.index, end: m.index + m[0].length });
    from = m.index + m[0].length;
  }
  return found.length >= 2 ? found : [];
}

function splitMarkers(text) {
  // "(1) … (2) …" anywhere, else "1. …" / "1) …" at the start of lines.
  let marks = findMarkers(text, (n) => new RegExp(`\\(\\s*${n}\\s*\\)`, "g"));
  if (!marks.length) marks = findMarkers(text, (n) => new RegExp(`^[ \\t]*${n}[.)][ \\t]+`, "gm"));
  if (!marks.length) return null;
  const docs = marks
    .map((m, i) => clean(text.slice(m.end, marks[i + 1]?.start ?? text.length)).replace(/[;,]$/, "").trim())
    .filter(Boolean);
  return { before: text.slice(0, marks[0].start), docs };
}

// One cell/paste → { title, scope, docs }. Text without a numbered list comes
// back whole as the title.
export function splitRequestText(raw) {
  const text = String(raw ?? "");
  const hit = splitMarkers(text);
  const lead = hit ? clean(hit.before).replace(/[:：]\s*$/, "").trim() : "";
  if (!hit || !lead || !hit.docs.length) return { title: text.trim(), scope: "", docs: [] };
  // "title – scope": the LAST spaced dash, unless a digit follows it (that is
  // a date range such as "16 ธ.ค. 2569 – 15 ม.ค. 2570").
  const dash = [...lead.matchAll(/\s[–—-]\s+(?!\d)/g)].pop();
  if (!dash || dash.index === 0) return { title: lead, scope: "", docs: hit.docs };
  return {
    title: lead.slice(0, dash.index).trim(),
    scope: lead.slice(dash.index + dash[0].length).trim(),
    docs: hit.docs,
  };
}

// The firm's textarea → list. One document per line; leading numbers/bullets
// are dropped (the portal numbers them) and a pasted "(1) … (2) …" is split.
export function parseDocLines(raw) {
  const text = String(raw ?? "");
  const hit = splitMarkers(text);
  if (hit && !clean(hit.before)) return hit.docs;
  return text.split(/\r?\n/)
    .map((l) => clean(l).replace(/^(?:\(\d+\)|\d+[.)](?=\s)|[-•*](?=\s))\s*/, ""))
    .filter(Boolean);
}
