// Entry paths for the "download all files (.zip)" export.
//
// Two jobs:
//  1. ORDER. A file manager sorts alphabetically, so the folders and files come
//     out in a different order from the portal. Prefix each category folder with
//     its position in the portal ("01_…") and each file with its number within
//     the category (the "01, 02…" shown beside the row) so a name sort matches.
//  2. LENGTH. Windows Explorer's built-in zip viewer refuses the WHOLE archive
//     ("Compressed (zipped) Folder is invalid") when any entry name is 260 bytes
//     or more in UTF-8 (verified: 259 ASCII bytes opens, 260 does not; Thai is
//     3 bytes a character, so ~86 characters is the limit). Long document
//     descriptions are common, so cap every entry safely below that.

export const MAX_ENTRY_BYTES = 240;   // hard ceiling for the whole "dir/dir/file" path
const MAX_DIR_PART_BYTES = 90;        // category / sub-folder / deliverable folder
const MAX_SUBDIR_BYTES = 60;

const enc = new TextEncoder();
export const byteLen = (s) => enc.encode(s).length;

// Trim to at most `max` UTF-8 bytes without splitting a character.
export function truncateBytes(str, max) {
  let out = "";
  let n = 0;
  for (const ch of str) {
    const b = byteLen(ch);
    if (n + b > max) break;
    out += ch;
    n += b;
  }
  return out;
}

// Characters Windows forbids in a name, plus trailing dots/spaces (also illegal).
export const safeName = (s) => String(s ?? "").replace(/[\\/:*?"<>|]/g, "_").trim().replace(/[. ]+$/, "");

const pad = (n) => String(n).padStart(2, "0");

// Split "report.final.xlsx" → ["report.final", ".xlsx"]; leaves odd/long "extensions" alone.
function splitExt(name) {
  const i = name.lastIndexOf(".");
  if (i <= 0 || name.length - i > 12) return [name, ""];
  return [name.slice(0, i), name.slice(i)];
}

// catNo: 1-based position of the category in the portal; prefix: "01" (the item's
// number inside its category), "v2" (a deliverable revision) or "" for none.
export function zipEntryPath({ catNo, category, subfolder, prefix, name }) {
  const dirs = [];
  const top = `${catNo ? pad(catNo) + "_" : ""}${safeName(category) || "_"}`;
  dirs.push(truncateBytes(top, MAX_DIR_PART_BYTES));
  if (subfolder) {
    for (const part of String(subfolder).split("/")) {
      const s = safeName(part);
      if (s) dirs.push(truncateBytes(s, MAX_SUBDIR_BYTES));
    }
  }
  const dir = dirs.join("/");
  const lead = prefix ? `${prefix}_` : "";
  const budget = MAX_ENTRY_BYTES - byteLen(dir) - 1;
  let file = `${lead}${safeName(name) || "file"}`;
  if (byteLen(file) > budget) {
    const [stem, ext] = splitExt(file);
    file = truncateBytes(stem, Math.max(8, budget - byteLen(ext))) + ext;
  }
  return `${dir}/${file}`;
}

// Two files can end up with the same path (same name under one item, or two names
// that got truncated alike); JSZip would silently keep only the last. Number them.
export function uniquePath(path, taken) {
  if (!taken.has(path)) { taken.add(path); return path; }
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const [stem, ext] = splitExt(path.slice(slash + 1));
  for (let n = 2; ; n++) {
    const cand = `${dir}${stem} (${n})${ext}`;
    if (!taken.has(cand)) { taken.add(cand); return cand; }
  }
}

// Name of the downloaded archive: company, the phase/period being exported and
// which download was chosen, so several exports sitting in one folder tell
// themselves apart. Wording matches the two buttons in the download dialog.
const MODE_ALL = "ทั้งหมด";
const MODE_NEW = "เฉพาะที่ยังไม่ได้โหลด";
const clip = (s, n) => safeName([...safeName(s)].slice(0, n).join(""));
export function zipFileName({ client, phase, onlyNew }) {
  return ["PBC", clip(client, 50), clip(phase, 50), onlyNew ? MODE_NEW : MODE_ALL]
    .filter(Boolean)
    .join("_") + ".zip";
}
