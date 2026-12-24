// =====================================================================
//  portalApi.js — the data layer between the React UI and Supabase.
//
//  Two namespaces, because the two roles authenticate differently:
//
//    firmApi   — for signed-in firm staff. Uses supabase-js directly;
//                Row Level Security scopes every read/write to the firm.
//    clientApi — for clients (no login). Everything tunnels through the
//                `portal` Edge Function with a 16-digit code + session token.
//
//  `map*` helpers convert the backend's snake_case rows into the camelCase
//  shape the prototype's components already expect (periodEnd, dueDate,
//  files[], …) so the UI can stay largely as-is.
//
//  Nothing here imports React — it's plain async functions, easy to test.
// =====================================================================
import { supabase, PORTAL_FN_URL, SUPABASE_ANON_KEY } from "./supabaseClient.js";
import { isItemOverdue } from "./dateUtils.js";

/* ---------- date helpers ----------------------------------------------- */
const toTs = (v) => (v ? new Date(v).getTime() : null); // ISO/date string -> ms epoch
const toDateOnly = (ts) =>
  ts == null ? null : new Date(ts).toISOString().slice(0, 10); // ms -> 'YYYY-MM-DD'

/* ---------- row mappers (backend -> UI shape) -------------------------- */
export function mapFile(row) {
  return {
    id: row.id,
    name: row.name,
    size: Number(row.size ?? 0),
    type: row.type || "",
    storagePath: row.storage_path,
    uploadedAt: toTs(row.uploaded_at),
    // Per firm user: the caller's own row in item_file_downloads (RLS returns only
    // theirs). NOT item_files.firm_downloaded_at — that is shared by every member,
    // so one colleague's zip would hide these files from everyone else.
    downloadedAt: toTs(row.item_file_downloads?.[0]?.downloaded_at),
    rejected: !!row.rejected,
    isSample: !!row.is_sample,
  };
}

export function mapHistory(row) {
  return { at: toTs(row.at), by: row.by, action: row.action };
}

export function mapItem(row) {
  return {
    id: row.id,
    ref: row.ref,
    category: row.category || "General",
    description: row.description,
    docs: Array.isArray(row.doc_list) ? row.doc_list : [],   // documents wanted, in order
    docScope: row.doc_scope || "",                           // what the list applies to
    required: !!row.required,
    dueDate: toTs(row.due_date),
    status: row.status,
    note: row.note || "",                // return reason (client-visible)
    firmNote: row.firm_note || "",       // firm-internal note
    archivedAt: toTs(row.archived_at),
    sort: row.sort ?? 0,
    periodId: row.period_id || null,
    files: (row.item_files || []).map(mapFile),
    history: (row.item_history || []).map(mapHistory),
    commentCount: row.item_comments?.[0]?.count ?? 0,
    lastFirmCommentAt: toTs(row.last_firm_comment_at),
  };
}

export function mapEngagement(row) {
  return {
    id: row.id,
    client: row.client,
    clientEmail: row.client_email || "",
    template: row.template,
    periodEnd: toTs(row.period_end),
    expiresAt: toTs(row.expires_at),
    autoDelete: !!row.auto_delete,
    firmSeenAt: toTs(row.firm_seen_at),
    createdAt: toTs(row.created_at),
    groupId: row.group_id || null,
    cadence: row.cadence || "once",      // 'once' | 'monthly' — drives the period switcher UI only
    language: row.language || "th",      // 'th' | 'en' — which language the CLIENT sees (portal UI + notify emails)
  };
}

// A period is one month of a recurring portal (or the single implicit period
// of a one-off audit portal). See supabase/migrations/20260720120000_periods.sql.
export function mapPeriod(row) {
  return {
    id: row.id,
    periodKey: row.period_key,           // sortable 'YYYY-MM', Gregorian — never display this
    label: row.label,                    // Thai display label, e.g. 'ก.ค. 2569'
    periodEnd: toTs(row.period_end),
    dueDate: toTs(row.due_date),
    status: row.status,                  // 'open' | 'closed'
    closedAt: toTs(row.closed_at),
    sort: row.sort ?? 0,
    // Audit phases only: the "ตัวอย่างเอกสาร" tab is on for this phase
    // (20261222000000_sample_documents.sql). Off by default.
    samplesEnabled: !!row.samples_enabled,
  };
}

// A file attached to a deliverable (firm -> client output). Note: when this
// row came back through the `portal` Edge Function (clientApi), storagePath
// is intentionally absent — the client never receives a raw storage path,
// only ever a short-lived presigned URL via clientApi.deliverableFileUrl.
export function mapDeliverableFile(row) {
  return {
    id: row.id,
    name: row.name,
    size: Number(row.size ?? 0),
    type: row.type || "",
    storagePath: row.storage_path,
    uploadedAt: toTs(row.uploaded_at),
    revision: row.revision ?? 1,   // which release this file belongs to
  };
}

// A deliverable: the firm's OUTPUT for a period (filed return, statements, a
// receipt). See supabase/migrations/20260720120100_deliverables.sql — status
// is 'draft' -> 'delivered' -> 'acknowledged'; a client never sees 'draft'.
export function mapDeliverable(row) {
  return {
    id: row.id,
    periodId: row.period_id || null,
    // 'deliverable' (bookkeeping output) | 'sample' (an example document the
    // firm gives an audit client). Same row shape and flow for both.
    kind: row.kind === "sample" ? "sample" : "deliverable",
    category: row.category || "อื่นๆ",
    title: row.title,
    note: row.note || "",
    status: row.status,
    dueDate: toTs(row.due_date),
    deliveredAt: toTs(row.delivered_at),
    viewedAt: toTs(row.viewed_at),
    acknowledgedAt: toTs(row.acknowledged_at),
    sort: row.sort ?? 0,
    // The RELEASED revision. Files above it are the firm assembling the next
    // one and are hidden from the client entirely (see the portal function).
    revision: row.revision ?? 1,
    revisionNote: row.revision_note || "",   // the client's reason, when they asked for a fix
    files: (row.deliverable_files || []).map(mapDeliverableFile),
  };
}

// Thai month abbreviations for a period's display label — Buddhist-era year,
// Gregorian month key. Mirrors the backfill logic in
// 20260720120000_periods.sql exactly so a newly-created portal's first
// period looks identical to one produced by that migration's backfill.
const TH_MONTH = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.",
                  "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
function defaultPeriodMeta(periodEndMs) {
  const d = periodEndMs ? new Date(periodEndMs) : new Date();
  const y = d.getFullYear();
  const m = d.getMonth(); // 0-based
  return {
    periodKey: `${y}-${String(m + 1).padStart(2, "0")}`,
    label: `${TH_MONTH[m]} ${y + 543}`,
  };
}
// The three cadences the portal understands. Anything unrecognised collapses to
// 'once' (a single-period audit portal) — a permissive coercion, since cadence
// is a UI hint, never a permission (see the periods migration header).
function coerceCadence(c) {
  return c === "monthly" || c === "phased" ? c : "once";
}

// Delete one firm-authored comment. RLS limits it to the user's portals;
// `by = 'Firm'` keeps client messages out of reach.
async function deleteFirmComment(table, commentId) {
  const { data, error } = await supabase.from(table)
    .delete().eq("id", commentId).eq("by", "Firm").select("id");
  if (error) throw error;
  if (!data || data.length === 0) throw new Error("ลบข้อความนี้ไม่ได้ (ลบได้เฉพาะข้อความของสำนักงาน)");
}

/* =====================================================================
   FIRM API — authenticated staff. RLS does the per-firm scoping.
   ===================================================================== */
export const firmApi = {
  /* ---- auth ---- */
  async signUp({ email, password, firmName, fullName }) {
    // firm_name / full_name land in user metadata; the handle_new_user
    // trigger provisions a firm + profile from them.
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { firm_name: firmName, full_name: fullName } },
    });
    if (error) throw error;
    return data;
  },

  async signIn({ email, password }) {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data;
  },

  async signOut() {
    const { error } = await supabase.auth.signOut({ scope: "local" });
    if (error) throw error;
  },

  // Subscribe to auth changes; returns an unsubscribe function.
  // cb receives (event, session) — event 'PASSWORD_RECOVERY' means the user
  // arrived via a reset link and should be shown a "set new password" form.
  onAuthChange(cb) {
    const { data } = supabase.auth.onAuthStateChange((event, session) => cb(event, session));
    return () => data.subscription.unsubscribe();
  },

  // Email a password-reset link (lands back on the app with a recovery token).
  async requestPasswordReset(email) {
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: window.location.origin,
    });
    if (error) throw error;
  },

  // Set a new password (called during a PASSWORD_RECOVERY session).
  async updatePassword(password) {
    const { error } = await supabase.auth.updateUser({ password });
    if (error) throw error;
  },

  async getSession() {
    const { data } = await supabase.auth.getSession();
    return data.session;
  },

  // The signed-in user's profile, incl. the `approved` gate. `select("*")`
  // (not "approved") so this still works before the approval migration is
  // applied; we then default a missing `approved` column to true so existing
  // users aren't locked out until the admin enables the gate.
  async getProfile() {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return null;
    const { data, error } = await supabase
      .from("profiles").select("*").eq("id", user.id).maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return { ...data, approved: data.approved ?? true };
  },

  /* ---- engagements (portals) ---- */

  // List this firm's portals (RLS-scoped). Returns UI-shaped engagements.
  // My role (owner/member) per engagement across all my portals. Defaults to
  // owner when there's no membership row (permissive / pre-sharing-migration).
  async listMyRoles() {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return {};
    const { data, error } = await supabase
      .from("portal_members").select("engagement_id, role, can_delete").eq("user_id", user.id);
    if (error) return {};
    return Object.fromEntries((data || []).map((m) => [m.engagement_id, { role: m.role, canDelete: m.can_delete }]));
  },

  async listEngagements() {
    const { data, error } = await supabase
      .from("engagements")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) throw error;
    const roles = await this.listMyRoles();
    return (data || []).map((r) => {
      const m = roles[r.id];
      return { ...mapEngagement(r), myRole: m?.role || "owner", myCanDelete: m?.canDelete ?? true };
    });
  },

  // Same list, plus per-engagement progress (total / accepted / by-status / pct)
  // for the firm dashboard. One extra query aggregates item statuses client-side.
  async listEngagementsWithProgress() {
    const list = await this.listEngagements();
    const { data: rows, error } = await supabase
      .from("request_items")
      .select("engagement_id, status, due_date, archived_at");
    if (error) throw error;
    // Files not yet pulled down, per portal. Retention is now "export before
    // the portal expires and let the objects go", so the dashboard has to be
    // able to say how much would actually be lost — a countdown with no
    // quantity attached is not something anyone acts on.
    const [{ data: unsaved }, { data: dfiles }] = await Promise.all([
      // "Not pulled down" is per user: files with no download row of mine (RLS
      // exposes only my own rows through the embed).
      supabase.from("item_files").select("engagement_id, item_file_downloads(file_id)"),
      supabase.from("deliverable_files").select("engagement_id"),
    ]);
    const pending = {};
    (unsaved || []).forEach((r) => {
      if (r.item_file_downloads?.length) return;
      pending[r.engagement_id] = (pending[r.engagement_id] || 0) + 1;
    });
    (dfiles || []).forEach((r) => { pending[r.engagement_id] = (pending[r.engagement_id] || 0) + 1; });
    const today = Date.now();
    const agg = {};
    (rows || []).forEach((r) => {
      if (r.archived_at) return; // archived items don't count toward progress
      const a = (agg[r.engagement_id] ||= { total: 0, accepted: 0, overdue: 0, by: {} });
      a.total++;
      a.by[r.status] = (a.by[r.status] || 0) + 1;
      if (r.status === "accepted") a.accepted++;
      if (isItemOverdue(r.status, r.due_date, today)) a.overdue++;
    });
    return list.map((e) => {
      const a = agg[e.id] || { total: 0, accepted: 0, overdue: 0, by: {} };
      return { ...e, total: a.total, accepted: a.accepted, overdue: a.overdue, by: a.by,
        unsavedFiles: pending[e.id] || 0,
        pct: a.total ? Math.round((a.accepted / a.total) * 100) : 0 };
    });
  },

  // Open follow-up items across the firm's portals for the dashboard panel:
  // still-open (not accepted / not archived) items with their due date + status.
  // RLS scopes this to the caller's own engagements, same as the queries above.
  async listFollowUps() {
    const { data, error } = await supabase
      .from("request_items")
      .select("id, engagement_id, description, due_date, status, archived_at")
      .neq("status", "accepted")
      .is("archived_at", null);
    if (error) throw error;
    return (data || []).map((r) => ({
      id: r.id,
      engagementId: r.engagement_id,
      description: r.description,
      dueDate: r.due_date ? new Date(r.due_date).getTime() : null,
      status: r.status,
    }));
  },

  // Full detail for one portal: engagement + items + files + history.
  // `periodId`, when given, scopes `items` to just that period — omit it and
  // this behaves EXACTLY as before (every item, every period), which is what
  // the existing firm UI relies on. `periods` is always returned in addition,
  // so a period switcher can be added on top without another round trip.
  async getEngagement(engagementId, periodId = null) {
    const { data: eng, error: e1 } = await supabase
      .from("engagements")
      .select("*")
      .eq("id", engagementId)
      .maybeSingle();
    if (e1) throw e1;
    if (!eng) return null;

    let itemsQuery = supabase
      .from("request_items")
      .select("*, item_files(*, item_file_downloads(downloaded_at)), item_history(*), item_comments(count)")
      .eq("engagement_id", engagementId)
      .order("sort");
    if (periodId) itemsQuery = itemsQuery.eq("period_id", periodId);
    const { data: items, error: e2 } = await itemsQuery;
    if (e2) throw e2;

    const { data: periodRows, error: e3 } = await supabase
      .from("periods")
      .select("*")
      .eq("engagement_id", engagementId)
      .order("sort");
    if (e3) throw e3;

    // My role/permission on this portal (permissive default so the app still
    // works before the sharing migration is applied).
    let myRole = "owner", myCanDelete = true;
    try {
      const { data: perms, error } = await supabase.rpc("my_portal_perms", { p_engagement: engagementId });
      if (!error && perms && perms.length) { myRole = perms[0].role; myCanDelete = perms[0].can_delete; }
    } catch { /* pre-migration */ }

    // Hide archived (soft-deleted) items from the main list — filtered client-
    // side so this still works before the archived_at migration is applied.
    const mapped = (items || []).map(mapItem).filter((it) => !it.archivedAt);
    return {
      ...mapEngagement(eng),
      items: mapped,
      myRole,
      myCanDelete,
      periods: (periodRows || []).map(mapPeriod),
    };
  },

  // Soft-delete an item into the Archived box.
  async archiveItem(itemId) {
    const { error } = await supabase.from("request_items").update({ archived_at: new Date().toISOString() }).eq("id", itemId);
    if (error) throw error;
    await this._logHistory(itemId, "Firm", "Archived");
  },
  async restoreItem(itemId) {
    const { error } = await supabase.from("request_items").update({ archived_at: null }).eq("id", itemId);
    if (error) throw error;
    await this._logHistory(itemId, "Firm", "Restored");
  },
  async listArchived(engagementId) {
    const { data, error } = await supabase
      .from("request_items").select("*, item_files(*, item_file_downloads(downloaded_at)), item_history(*), item_comments(count)")
      .eq("engagement_id", engagementId).not("archived_at", "is", null).order("sort");
    if (error) throw error;
    return (data || []).map(mapItem);
  },
  // Delete R2 objects via the firmfiles function, and THROW if any of them
  // survived. `functions.invoke` resolves (it does not throw) on a non-2xx
  // response, so the result has to be inspected explicitly. Callers delete the
  // item_files rows straight after — those rows hold storage_path, the only
  // record that the object exists — so a swallowed failure here would strand
  // the object in the bucket with nothing left pointing at it.
  async _deleteObjects(paths) {
    const keys = (paths || []).filter(Boolean);
    if (!keys.length) return;
    const { data, error } = await supabase.functions.invoke("firmfiles", {
      body: { action: "delete", storage_paths: keys },
    });
    const why = error?.message || data?.error;
    if (why) throw new Error(`ลบไฟล์ออกจาก storage ไม่สำเร็จ (${why}) — ยังไม่ได้ลบข้อมูล กรุณาลองใหม่`);
  },

  // Permanently delete an item + its storage objects (owner/can_delete gated in UI).
  async purgeItem(itemId) {
    const { data: files, error: fe } = await supabase.from("item_files").select("storage_path").eq("item_id", itemId);
    if (fe) throw fe;
    await this._deleteObjects((files || []).map((f) => f.storage_path));
    const { error } = await supabase.from("request_items").delete().eq("id", itemId);
    if (error) throw error;
  },

  /* ---- LINE notifications (firm-level) ---- */
  async lineStatus() {
    const { data, error } = await supabase.rpc("line_status");
    if (error) throw error;
    return (data && data[0]) || { linked: false, code: null };
  },
  async lineGenerateCode() {
    const { data, error } = await supabase.rpc("line_generate_code");
    if (error) throw error;
    return data;
  },
  async lineUnlink() {
    const { error } = await supabase.rpc("line_unlink");
    if (error) throw error;
  },

  /* ---- portal sharing (members) ---- */
  async listPortalMembers(engagementId) {
    const { data, error } = await supabase.rpc("list_portal_members", { p_engagement: engagementId });
    if (error) throw error;
    return (data || []).map((m) => ({ userId: m.user_id, email: m.email, role: m.role, canDelete: m.can_delete }));
  },
  async addPortalMember(engagementId, email, role) {
    const { error } = await supabase.rpc("add_portal_member", { p_engagement: engagementId, p_email: email, p_role: role });
    if (error) throw error;
  },
  async setPortalMember(engagementId, userId, role, canDelete) {
    const { error } = await supabase.rpc("set_portal_member", { p_engagement: engagementId, p_user: userId, p_role: role, p_can_delete: canDelete });
    if (error) throw error;
  },
  async removePortalMember(engagementId, userId) {
    const { error } = await supabase.rpc("remove_portal_member", { p_engagement: engagementId, p_user: userId });
    if (error) throw error;
  },
  // A non-owner member drops their own access (the owner-gated remove RPC
  // refuses self-removal, so leaving needs its own entry point).
  async leavePortal(engagementId) {
    const { error } = await supabase.rpc("leave_portal", { p_engagement: engagementId });
    if (error) throw error;
  },

  /* ---- client groups (share several portals via one link + code) ---- */
  async listClientGroups() {
    const { data, error } = await supabase
      .from("client_groups").select("id, name, created_at").order("created_at", { ascending: false });
    if (error) throw error;
    return (data || []).map((g) => ({ id: g.id, name: g.name, createdAt: toTs(g.created_at) }));
  },
  async createClientGroup({ name, code }) {
    const { data, error } = await supabase.rpc("create_client_group", {
      p_name: name || "", p_code: String(code).replace(/\D/g, ""),
    });
    if (error) throw error;
    return data; // new group id
  },
  async setGroupCode(groupId, code) {
    const { error } = await supabase.rpc("set_group_code", { p_group: groupId, p_code: String(code).replace(/\D/g, "") });
    if (error) throw error;
  },
  // Assign an engagement to a group (pass null to un-assign).
  async setEngagementGroup(engagementId, groupId) {
    const { error } = await supabase.rpc("set_engagement_group", { p_engagement: engagementId, p_group: groupId || null });
    if (error) throw error;
  },
  async deleteClientGroup(groupId) {
    const { error } = await supabase.from("client_groups").delete().eq("id", groupId);
    if (error) throw error;
  },

  // Create a portal from a template.
  //   meta  = { client, template, periodEnd (ms|null), code, retentionDays, autoDelete, clientEmail?, cadence? }
  //   items = [{ ref, category, description, required, dueDate (ms|null), status?, note?, sort? }]
  // The RPC hashes the code in the DB and returns the new engagement id;
  // we then bulk-insert the request_items (the template lives in the UI,
  // not the backend).
  //
  // Every portal needs at least one period from the moment it's created — an
  // annual audit portal gets exactly one and never opens a second; a monthly
  // portal opens more later via openPeriod(). The periods migration's backfill
  // only covers engagements that already existed when it ran, so a brand-new
  // engagement would otherwise sit at zero periods and every period-aware
  // client action (data/periods/deliverables) would have nothing to resolve.
  async createEngagement(meta, items = []) {
    const { data: engagementId, error } = await supabase.rpc("create_engagement", {
      p_client: meta.client,
      p_template: meta.template,
      p_period_end: toDateOnly(meta.periodEnd),
      p_code: String(meta.code).replace(/\D/g, ""),
      p_retention_days: meta.retentionDays ?? null,
      p_auto_delete: meta.autoDelete ?? true,
    });
    if (error) throw error;

    if (meta.clientEmail) {
      await supabase.from("engagements")
        .update({ client_email: meta.clientEmail.trim() }).eq("id", engagementId);
    }
    if (meta.cadence) {
      await supabase.from("engagements")
        .update({ cadence: coerceCadence(meta.cadence) }).eq("id", engagementId);
    }
    if (meta.language) {
      await supabase.from("engagements")
        .update({ language: meta.language === "en" ? "en" : "th" }).eq("id", engagementId);
    }

    const { periodKey, label } = defaultPeriodMeta(meta.periodEnd);
    const periodId = await this.openPeriod(engagementId, {
      periodKey, label, periodEnd: meta.periodEnd, dueDate: null,
    });

    if (items.length) {
      // Every row of a bulk insert needs the same keys (a missing one is sent
      // as null, which the not-null columns refuse).
      const withDocs = items.some((it) => it.docs?.length);
      const rows = items.map((it, i) => ({
        engagement_id: engagementId,
        period_id: it.periodId || periodId,
        ref: it.ref ?? String(i + 1).padStart(2, "0"),
        category: it.category || "General",
        description: it.description,
        required: it.required ?? true,
        due_date: toDateOnly(it.dueDate),
        status: it.status || "outstanding",
        note: it.note || "",
        sort: it.sort ?? i,
        ...(withDocs ? { doc_list: it.docs || [], doc_scope: it.docScope || "" } : {}),
      }));
      const { error: e2 } = await supabase.from("request_items").insert(rows);
      if (e2) throw e2;
    }
    return engagementId;
  },

  // Change a portal's cadence after creation ('once' = single audit portal,
  // 'monthly' = offer the period switcher / "open next month", 'phased' = audit
  // phases with named periods). UI-only switch — see the periods migration
  // header; never gates permissions.
  async setCadence(engagementId, cadence) {
    const { error } = await supabase.from("engagements")
      .update({ cadence: coerceCadence(cadence) }).eq("id", engagementId);
    if (error) throw error;
  },

  // Update the client contact email (where notifications are sent).
  async setClientEmail(engagementId, email) {
    const { error } = await supabase
      .from("engagements").update({ client_email: email.trim() || null }).eq("id", engagementId);
    if (error) throw error;
  },

  // Change the portal's period-end (the "งวดสิ้นสุด" in the header) without
  // recreating the portal. Allowed by the portal_engagements_update RLS
  // policy, same as client_email. Pass ms epoch or null; null clears it.
  async setPeriodEnd(engagementId, ms) {
    const { error } = await supabase
      .from("engagements").update({ period_end: toDateOnly(ms) }).eq("id", engagementId);
    if (error) throw error;
  },

  // Which language the CLIENT sees — the portal UI and notify emails.
  // Editable any time after creation, same update-in-place pattern as
  // setPeriodEnd/setClientEmail above.
  async setLanguage(engagementId, lang) {
    const { error } = await supabase
      .from("engagements").update({ language: lang === "en" ? "en" : "th" }).eq("id", engagementId);
    if (error) throw error;
  },

  // Rename a document category (a grouping label shared by request items). A
  // category is just the `category` text on each item — no separate table — so
  // renaming one means updating every item that carries the old name. Scoped
  // to a single period when `periodId` is given (the firm renames the month
  // they're viewing; closed/other months keep their labels, and the next
  // month cloned from this one inherits the new name), else engagement-wide.
  async renameCategory(engagementId, oldCat, newCat, periodId = null) {
    const name = String(newCat || "").trim();
    if (!name || name === oldCat) return;
    let q = supabase.from("request_items")
      .update({ category: name }).eq("engagement_id", engagementId).eq("category", oldCat);
    if (periodId) q = q.eq("period_id", periodId);
    const { error } = await q;
    if (error) throw error;
  },

  // Trigger a client email via the `notify` Edge Function (firm-authenticated).
  // kind: 'invite' | 'returned'. opts may include { item_id, portal_url }.
  async notify(engagementId, kind, opts = {}) {
    const { data, error } = await supabase.functions.invoke("notify", {
      body: { engagement_id: engagementId, kind, ...opts },
    });
    if (error) throw error;
    return data;
  },

  // Change the 16-digit code (hashing happens in the DB).
  async setPortalCode(engagementId, code) {
    const { error } = await supabase.rpc("set_portal_code", {
      p_engagement: engagementId,
      p_code: String(code).replace(/\D/g, ""),
    });
    if (error) throw error;
  },

  // Update retention/expiry. expiresAt is ms-epoch or null (= never expires).
  async setRetention(engagementId, { expiresAt, autoDelete }) {
    const { error } = await supabase
      .from("engagements")
      .update({
        expires_at: expiresAt == null ? null : new Date(expiresAt).toISOString(),
        auto_delete: !!autoDelete,
      })
      .eq("id", engagementId);
    if (error) throw error;
  },

  // Delete a portal. First purge its R2 objects (while the caller is still a
  // member, so firmfiles authorises the delete), THEN drop the DB rows
  // (items/files/history cascade). If the R2 step fails we abort and keep the
  // rows: the portal stays deletable and the user can retry. Deleting the rows
  // anyway would leave the objects in the bucket with no path left to find them.
  async deleteEngagement(engagementId) {
    const { data: files, error: fe } = await supabase.from("item_files")
      .select("storage_path").eq("engagement_id", engagementId);
    if (fe) throw fe;
    await this._deleteObjects((files || []).map((f) => f.storage_path));
    const { error } = await supabase.from("engagements").delete().eq("id", engagementId);
    if (error) throw error;
  },

  /* ---- request items ---- */
  // item.periodId is optional — pass it when adding a request to a specific
  // month of a monthly portal; omitted, it stays null (fine for one-off
  // audit portals where every item already carries the engagement's single
  // period, and for pre-periods call sites that don't know about this yet).
  async addItem(engagementId, item, sort = 0) {
    const { data, error } = await supabase
      .from("request_items")
      .insert({
        engagement_id: engagementId,
        period_id: item.periodId || null,
        ref: item.ref,
        category: item.category || "General",
        description: item.description,
        required: item.required ?? true,
        due_date: toDateOnly(item.dueDate),
        status: item.status || "outstanding",
        note: item.note || "",
        sort,
        ...(item.docs?.length ? { doc_list: item.docs, doc_scope: item.docScope || "" } : {}),
      })
      .select("*, item_files(*), item_history(*), item_comments(count)")
      .single();
    if (error) throw error;
    await this._logHistory(data.id, "Firm", "Requested");
    return mapItem(data);
  },

  async deleteItem(itemId) {
    const { error } = await supabase.from("request_items").delete().eq("id", itemId);
    if (error) throw error;
  },

  // Persist a drag-to-reorder: updates = [{ id, sort }] (only the rows that
  // moved — see lib/reorder.js). The client portal orders by the same column.
  async reorderItems(updates) {
    const results = await Promise.all(
      (updates || []).map((u) => supabase.from("request_items").update({ sort: u.sort }).eq("id", u.id)),
    );
    const failed = results.find((r) => r.error);
    if (failed) throw failed.error;
  },

  // Partial return: flag specific files rejected / clear the rest.
  async setItemFileRejections(rejectedIds, okIds) {
    if (rejectedIds && rejectedIds.length) {
      const { error } = await supabase.from("item_files").update({ rejected: true }).in("id", rejectedIds);
      if (error) throw error;
    }
    if (okIds && okIds.length) {
      const { error } = await supabase.from("item_files").update({ rejected: false }).in("id", okIds);
      if (error) throw error;
    }
  },

  // Edit an item's description, document list and/or per-item due date (ms epoch | null).
  async updateItem(itemId, patch) {
    // read current values so we only log fields that actually changed
    const { data: cur } = await supabase.from("request_items").select("description, due_date").eq("id", itemId).maybeSingle();
    const row = {};
    if (patch.description !== undefined) row.description = patch.description;
    if (patch.dueDate !== undefined) row.due_date = toDateOnly(patch.dueDate);
    if (patch.docs !== undefined) row.doc_list = patch.docs;
    if (patch.docScope !== undefined) row.doc_scope = patch.docScope;
    const { error } = await supabase.from("request_items").update(row).eq("id", itemId);
    if (error) throw error;
    if (patch.description !== undefined && cur && patch.description !== cur.description) await this._logHistory(itemId, "Firm", "Renamed");
    if (patch.dueDate !== undefined && cur && toDateOnly(patch.dueDate) !== cur.due_date) await this._logHistory(itemId, "Firm", "Rescheduled");
  },

  // Total bytes stored across the firm's files (RLS-scoped via item_files).
  async getStorageUsage() {
    const { data, error } = await supabase.from("item_files").select("size");
    if (error) throw error;
    return (data || []).reduce((n, r) => n + Number(r.size || 0), 0);
  },

  // Aggregate size of the whole shared R2 bucket (bytes + object count) so the
  // dashboard can show overall usage vs the 10 GB quota. Needs the firmfiles
  // `usage` action deployed; callers should tolerate a failure (older deploy).
  async getBucketUsage() {
    const { data, error } = await supabase.functions.invoke("firmfiles", { body: { action: "usage" } });
    if (error) throw error;
    return data; // { bytes, count }
  },

  // Dashboard analytics (optionally scoped to one engagement, and within it to
  // one period — e.g. one month of a monthly-cadence portal). periodId null
  // means "every period that engagement has", which for a one-off audit
  // portal (exactly one period) is the only period it has anyway — same
  // result either way, no separate behaviour to maintain.
  // { weekly:[{week,n}], avgTurnaround, turnaroundCount, aging:{ requested|waiting|overdue: {d0_7,d7_14,d14_30,d30} } }
  async getAnalytics(engagementId = null, periodId = null) {
    const { data, error } = await supabase.rpc("firm_analytics", { p_engagement: engagementId || null, p_period: periodId || null });
    if (error) return null;
    return data;
  },

  // The log rows firm_analytics() averaged over — one per request item, one per
  // comment reply pair — so the PDF report can show its working. Throws: the
  // report is worthless without them, and the caller surfaces the failure.
  // Same engagement/period scoping as getAnalytics, so the report reconciles
  // against the exact same population the dashboard numbers were computed
  // from. { now, items:[…] (each tagged with periodLabel), replies:[…] }
  async getAnalyticsEvidence(engagementId = null, periodId = null) {
    const { data, error } = await supabase.rpc("firm_analytics_evidence", { p_engagement: engagementId || null, p_period: periodId || null });
    if (error) throw error;
    return data;
  },

  // Recent client activity across the firm's portals, for the notification
  // center. Each is "unread" if it happened after the firm last viewed that
  // portal (engagements.firm_seen_at).
  async listNotifications(limit = 100) {
    const { data, error } = await supabase
      .from("item_history")
      .select("id, at, action, by, actor, request_items!inner(description, engagement_id, engagements!inner(client, firm_seen_at))")
      .order("at", { ascending: false })
      .limit(limit);
    if (error) throw error;
    return (data || []).map((h) => {
      const it = h.request_items || {};
      const e = it.engagements || {};
      const isClient = h.by === "Client";
      return {
        id: h.id,
        at: toTs(h.at),
        action: h.action,
        by: h.by,
        actor: h.actor || null,
        itemDescription: it.description || "",
        engagementId: it.engagement_id,
        client: e.client || "",
        // Only client activity counts as "unread" for the firm's bell.
        unread: isClient && (!e.firm_seen_at || new Date(h.at) > new Date(e.firm_seen_at)),
      };
    });
  },

  // Mark a portal as seen now (clears its unread notifications).
  async markEngagementSeen(engagementId) {
    const { error } = await supabase
      .from("engagements").update({ firm_seen_at: new Date().toISOString() }).eq("id", engagementId);
    if (error) throw error;
  },

  // Mark every portal seen (RLS scopes the update to this firm).
  async markAllSeen() {
    const { error } = await supabase
      .from("engagements").update({ firm_seen_at: new Date().toISOString() }).not("id", "is", null);
    if (error) throw error;
  },

  // Who is acting (firm member display name) — set once after sign-in so
  // item_history can record it. See setActor below.
  _actor: null,
  setActor(name) { this._actor = name || null; },

  // Firm-internal note on an item (not exposed to clients). Logged so the
  // activity feed shows "· {actor} เพิ่มโน้ต".
  async setItemNote(itemId, note) {
    const { error } = await supabase
      .from("request_items").update({ firm_note: note }).eq("id", itemId);
    if (error) throw error;
    if (note && note.trim()) await this._logHistory(itemId, "Firm", "Note");
  },

  // ---- per-item comment thread (firm ⇄ client) ----
  async listComments(itemId) {
    const { data, error } = await supabase
      .from("item_comments").select("id, by, author, body, created_at").eq("item_id", itemId).order("created_at");
    if (error) throw error;
    return (data || []).map((c) => ({ id: c.id, by: c.by, author: c.author, body: c.body, at: toTs(c.created_at) }));
  },
  async addComment(itemId, engagementId, body) {
    const text = (body || "").trim();
    if (!text) return;
    const { error } = await supabase.from("item_comments")
      .insert({ item_id: itemId, engagement_id: engagementId, by: "Firm", author: this._actor, body: text.slice(0, 2000) });
    if (error) throw error;
    await this._logHistory(itemId, "Firm", "Commented");
  },
  // Firm may take back its own messages only; a client's message stays
  // (the `by` filter makes a client comment id delete nothing → error).
  async deleteComment(commentId) {
    return deleteFirmComment("item_comments", commentId);
  },
  // Items with unread CLIENT comments in this engagement → { itemId: count }.
  async listUnreadComments(engagementId) {
    const { data, error } = await supabase.rpc("unread_comment_items", { p_engagement: engagementId });
    if (error) return {};
    return Object.fromEntries((data || []).map((r) => [r.item_id, r.n]));
  },
  // Mark this item's comments as read (clears its unread notification).
  async markItemRead(itemId) {
    await supabase.rpc("mark_item_read", { p_item: itemId });
  },

  // Firm review transitions. `note` is only used for "returned".
  async setItemStatus(itemId, status, action, note) {
    const patch = { status };
    if (note !== undefined) patch.note = note;
    const { error } = await supabase.from("request_items").update(patch).eq("id", itemId);
    if (error) throw error;
    if (action) await this._logHistory(itemId, "Firm", action);
  },

  startReview: (id) => firmApi.setItemStatus(id, "review", "Started review"),
  acceptItem: (id) => firmApi.setItemStatus(id, "accepted", "Accepted"),
  returnItem: (id, note) => firmApi.setItemStatus(id, "returned", "Returned", note),
  reopenItem: (id) => firmApi.setItemStatus(id, "outstanding", "Reopened", ""),

  async _logHistory(itemId, by, action) {
    const row = { item_id: itemId, by, action };
    if (by === "Firm" && this._actor) row.actor = this._actor;
    const { error } = await supabase.from("item_history").insert(row);
    if (error) throw error;
  },

  /* ---- files ---- */
  // Mark files as downloaded BY THE SIGNED-IN USER. Each firm member has their
  // own "already downloaded" state (item_file_downloads), so staff A zipping
  // everything does not make staff B's "only new files" zip come up empty.
  // item_files.firm_downloaded_at is still stamped: it means "someone at the
  // firm opened this" and feeds the analytics first-view numbers.
  async markFilesDownloaded(fileIds) {
    if (!fileIds || !fileIds.length) return;
    const { data: { session } } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    if (!userId) throw new Error("not signed in — cannot record the download");
    const at = new Date().toISOString();
    const { error } = await supabase.from("item_file_downloads").upsert(
      fileIds.map((file_id) => ({ file_id, user_id: userId, downloaded_at: at })),
      { onConflict: "file_id,user_id" },
    );
    if (error) throw error;
    const { error: e2 } = await supabase.from("item_files").update({ firm_downloaded_at: at }).in("id", fileIds);
    if (e2) throw e2;
  },

  // Firm uploads a sample/reference file to an item (visible to the client).
  // Presigned PUT via the firmfiles function -> PUT to R2 -> record the row.
  async uploadSample(engagementId, itemId, file) {
    const { data, error } = await supabase.functions.invoke("firmfiles", {
      body: { action: "upload", engagement_id: engagementId, item_id: itemId, filename: file.name, type: file.type },
    });
    if (error) throw error;
    const res = await fetch(data.put_url, {
      method: "PUT", body: file, headers: { "Content-Type": file.type || "application/octet-stream" },
    });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    const { error: e2 } = await supabase.from("item_files").insert({
      item_id: itemId, engagement_id: engagementId,
      name: file.name, size: file.size, type: file.type, storage_path: data.path, is_sample: true,
    });
    if (e2) throw e2;
  },

  async removeSample(fileId, storagePath) {
    await this._deleteObjects([storagePath]);
    const { error } = await supabase.from("item_files").delete().eq("id", fileId);
    if (error) throw error;
  },

  /* ---- periods: the months of a recurring portal ----------------------- */
  // A one-off audit portal has exactly one period (created with it, or added
  // by the periods migration's backfill), so callers never need a
  // "does this portal have periods?" branch.
  async listPeriods(engagementId) {
    const { data, error } = await supabase.from("periods")
      .select("id, engagement_id, period_key, label, period_end, due_date, status, closed_at, sort, samples_enabled")
      .eq("engagement_id", engagementId).order("sort");
    if (error) throw error;
    return (data || []).map(mapPeriod);
  },

  // Open the next month, carrying the previous period's live request list
  // over. The cloning happens inside open_period() so the copied items commit
  // together with the period row — a month that opened with no request list
  // would leave the client staring at an empty portal.
  //
  // `clone` (default true) carries the previous period's live request list over
  // — right for a bookkeeping month, wrong for a fresh audit phase, which starts
  // empty and is filled by import/manual add. Pass clone:false there.
  async openPeriod(engagementId, { periodKey, label, periodEnd = null, dueDate = null, cloneFrom = null, clone = true } = {}) {
    const meta = defaultPeriodMeta(periodEnd);
    const { data, error } = await supabase.rpc("open_period", {
      p_engagement: engagementId,
      p_period_key: periodKey || meta.periodKey,
      p_label: label || meta.label,
      p_period_end: toDateOnly(periodEnd),
      p_due_date: toDateOnly(dueDate),
      p_clone_from: cloneFrom,
      p_clone: clone,
    });
    if (error) throw error;
    return data;   // the new period's id
  },

  // Rename a period's display label (audit phases are named by the firm; month
  // labels are derived and never need this). RPC-guarded to the firm's portals.
  async setPeriodLabel(periodId, label) {
    const { error } = await supabase.rpc("set_period_label", { p_period: periodId, p_label: label });
    if (error) throw error;
  },

  // Delete a period outright — for a phase opened by mistake. Cascades to its
  // request items + their files; refuses to delete a portal's last period.
  async deletePeriod(periodId) {
    const { error } = await supabase.rpc("delete_period", { p_period: periodId });
    if (error) throw error;
  },

  // Close a finished month (read-only for the client) or reopen it when a
  // late document turns up.
  async setPeriodStatus(periodId, status) {
    const { error } = await supabase.rpc("set_period_status", { p_period: periodId, p_status: status });
    if (error) throw error;
  },

  // Turn the "ตัวอย่างเอกสาร" tab on/off for one audit phase. A plain update:
  // RLS on periods (portal_periods) already limits it to the firm's portals,
  // and the portal function reads this flag to gate the client's access.
  async setPeriodSamples(periodId, enabled) {
    const { error } = await supabase.from("periods").update({ samples_enabled: !!enabled }).eq("id", periodId);
    if (error) throw error;
  },

  /* ---- deliverables: the firm's output back to the client -------------- */
  // Unlike clientApi.listDeliverables this DOES include drafts — drafts are
  // the firm's own work-in-progress shelf, which the client must never see.
  async listDeliverables(engagementId, periodId = null) {
    let query = supabase.from("deliverables")
      .select("id, engagement_id, period_id, kind, category, title, note, status, due_date, delivered_at, viewed_at, acknowledged_at, sort, revision, revision_note, deliverable_files(id, name, size, type, storage_path, uploaded_at, revision)")
      .eq("engagement_id", engagementId).order("sort");
    if (periodId) query = query.eq("period_id", periodId);
    const { data, error } = await query;
    if (error) throw error;
    return (data || []).map(mapDeliverable);
  },

  // kind 'sample' = an example document for an audit client; it must carry the
  // phase (periodId) it belongs to, since that phase's switch gates it.
  async createDeliverable(engagementId, { periodId = null, category, title, note = "", dueDate = null, kind = "deliverable" } = {}) {
    const { data, error } = await supabase.from("deliverables")
      .insert({
        engagement_id: engagementId,
        period_id: periodId,
        category: category || (kind === "sample" ? "อื่นๆ" : "ภาษี"),
        title,
        note,
        due_date: toDateOnly(dueDate),
        // Only sent for samples, so a bookkeeping deliverable still saves on a
        // database where the sample-documents migration hasn't run yet.
        ...(kind === "sample" ? { kind: "sample" } : {}),
      })
      .select("id").single();
    if (error) throw error;
    return data.id;
  },

  // Patch semantics: only keys actually present are written, so a caller can
  // update the note without accidentally blanking the due date.
  async updateDeliverable(deliverableId, patch = {}) {
    const row = {};
    if (patch.title !== undefined) row.title = patch.title;
    if (patch.note !== undefined) row.note = patch.note;
    if (patch.category !== undefined) row.category = patch.category;
    if (patch.periodId !== undefined) row.period_id = patch.periodId;
    if (patch.dueDate !== undefined) row.due_date = toDateOnly(patch.dueDate);
    if (!Object.keys(row).length) return;
    const { error } = await supabase.from("deliverables").update(row).eq("id", deliverableId);
    if (error) throw error;
  },

  // Release a draft to the client. Goes through the RPC rather than a plain
  // status update so the "must have at least one file attached" rule is
  // enforced server-side and delivered_at is stamped exactly once.
  async deliverDeliverable(deliverableId) {
    const { error } = await supabase.rpc("deliver_deliverable", { p_deliverable: deliverableId });
    if (error) throw error;
  },

  // R2 objects go BEFORE the rows, the same ordering discipline as every
  // other delete here: a row without its object is recoverable noise, but an
  // object without its row is an orphan nothing points at any more.
  async deleteDeliverable(deliverableId) {
    const { data: files, error } = await supabase.from("deliverable_files")
      .select("storage_path").eq("deliverable_id", deliverableId);
    if (error) throw error;
    const paths = (files || []).map((f) => f.storage_path).filter(Boolean);
    if (paths.length) await this._deleteObjects(paths);
    const { error: e2 } = await supabase.from("deliverables").delete().eq("id", deliverableId);
    if (e2) throw e2;
  },

  async uploadDeliverableFile(engagementId, deliverableId, file) {
    const { data, error } = await supabase.functions.invoke("firmfiles", {
      body: {
        action: "upload_deliverable",
        engagement_id: engagementId,
        deliverable_id: deliverableId,
        filename: file.name,
        type: file.type,
      },
    });
    if (error) throw error;
    const res = await fetch(data.put_url, {
      method: "PUT", body: file, headers: { "Content-Type": file.type || "application/octet-stream" },
    });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    const { error: e2 } = await supabase.from("deliverable_files").insert({
      deliverable_id: deliverableId, engagement_id: engagementId,
      name: file.name, size: file.size, type: file.type, storage_path: data.path,
    });
    if (e2) throw e2;
  },

  async removeDeliverableFile(fileId, storagePath) {
    await this._deleteObjects([storagePath]);
    const { error } = await supabase.from("deliverable_files").delete().eq("id", fileId);
    if (error) throw error;
  },

  // Same two-way thread the request items have, on the deliverable instead.
  async listDeliverableComments(deliverableId) {
    const { data, error } = await supabase.from("deliverable_comments")
      .select("id, by, author, body, created_at").eq("deliverable_id", deliverableId).order("created_at");
    if (error) throw error;
    return (data || []).map((c) => ({ id: c.id, by: c.by, author: c.author, body: c.body, at: toTs(c.created_at) }));
  },
  async addDeliverableComment(deliverableId, engagementId, body) {
    const { error } = await supabase.from("deliverable_comments")
      .insert({ deliverable_id: deliverableId, engagement_id: engagementId, by: "Firm", author: this._actor, body });
    if (error) throw error;
  },
  async deleteDeliverableComment(commentId) {
    return deleteFirmComment("deliverable_comments", commentId);
  },

  // Short-lived R2 download URL (presigned via the firmfiles function).
  // Pass { inline:true, contentType } to get an in-page preview URL instead.
  // opts: { inline, contentType, filename }. Pass `filename` for anything the
  // user saves — without it the browser names the file after the object key,
  // which carries the uniqueness timestamp we prepend on upload.
  // (The lifetime is fixed server-side; earlier call sites passed a number
  // here as if it were seconds, which never did anything.)
  async signedDownloadUrl(storagePath, opts = {}) {
    const { data, error } = await supabase.functions.invoke("firmfiles", {
      body: {
        action: "download",
        storage_path: storagePath,
        inline: opts.inline || false,
        content_type: opts.contentType || null,
        filename: opts.filename || null,
      },
    });
    if (error) throw error;
    return data.url;
  },
};

/* =====================================================================
   CLIENT API — no login. Everything goes through the `portal` Edge
   Function with the 16-digit code, then a session token (8h).
   ===================================================================== */
async function callPortal(action, payload = {}) {
  const res = await fetch(PORTAL_FN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY },
    body: JSON.stringify({ action, ...payload }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body?.error || `portal ${action} failed (${res.status})`);
    err.status = res.status; // e.g. 401 wrong code, 429 throttled, 403 wrong item
    throw err;
  }
  return body;
}

export const clientApi = {
  // Verify the 16-digit code -> { token, expiresAt }. Throws on wrong code
  // (status 401), throttle lock (status 429), or a grouped portal (status 409).
  async unlock(engagementId, code) {
    const { token, expires_at } = await callPortal("unlock", {
      engagement_id: engagementId,
      code: String(code).replace(/\D/g, ""),
    });
    return { token, expiresAt: toTs(expires_at) };
  },

  // Verify a GROUP code -> a group session token that can reach every portal
  // in the group (one engagement at a time via engagementId below).
  async groupUnlock(groupId, code) {
    const { token, expires_at } = await callPortal("group_unlock", {
      group_id: groupId,
      code: String(code).replace(/\D/g, ""),
    });
    return { token, expiresAt: toTs(expires_at) };
  },

  // The group's companies + progress summary (for the client group dashboard).
  async groupData(token) {
    const { group, companies } = await callPortal("group_data", { token });
    return {
      group: group || null,
      companies: (companies || []).map((c) => ({
        id: c.id, client: c.client, template: c.template, periodEnd: toTs(c.period_end),
        total: c.total, accepted: c.accepted, pct: c.pct, by: c.by || {},
      })),
    };
  },

  // Load one portal's items + files (UI-shaped). `engagementId` is required
  // for a group session, ignored for a single-portal session.
  // `periodId` picks which month to load; omit it and the server chooses the
  // newest OPEN period (falling back to the newest overall once every month
  // has been closed). It always reports back which period it actually served
  // as `activePeriodId`, so a period switcher can highlight the right month
  // without having to re-derive that rule on the client.
  async fetchData(token, engagementId, periodId = null) {
    const { engagement, items, period_id } = await callPortal("data", {
      token, engagement_id: engagementId, period_id: periodId,
    });
    return {
      engagement: engagement ? mapEngagement(engagement) : null,
      items: (items || []).map(mapItem),
      activePeriodId: period_id || null,
    };
  },

  // High-level: upload one File for an item, end to end
  // (mint signed URL -> upload bytes -> confirm).
  async uploadDocument(token, itemId, file, engagementId) {
    const { path, put_url } = await callPortal("upload_url", {
      token,
      engagement_id: engagementId,
      item_id: itemId,
      filename: file.name,
      type: file.type,
      size: file.size,
    });

    const res = await fetch(put_url, {
      method: "PUT",
      body: file,
      headers: { "Content-Type": file.type || "application/octet-stream" },
    });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);

    await callPortal("confirm", {
      token,
      engagement_id: engagementId,
      item_id: itemId,
      name: file.name,
      size: file.size,
      type: file.type,
      storage_path: path,
    });
    return { storagePath: path };
  },

  // Delete one of the client's uploaded files (allowed until the firm accepts).
  async removeFile(token, itemId, fileId, engagementId) {
    await callPortal("remove_file", { token, engagement_id: engagementId, item_id: itemId, file_id: fileId });
  },

  // Signed URL to download a firm-provided sample file in this portal.
  async sampleUrl(token, fileId, engagementId) {
    const { url } = await callPortal("sample_url", { token, engagement_id: engagementId, file_id: fileId });
    return url;
  },

  // Inline presigned URL to PREVIEW any file in this portal (own upload or sample).
  async fileUrl(token, fileId, engagementId) {
    const { url } = await callPortal("file_url", { token, engagement_id: engagementId, file_id: fileId });
    return url;
  },

  // ---- per-item comment thread ----
  async listComments(token, itemId, engagementId) {
    const { comments } = await callPortal("list_comments", { token, engagement_id: engagementId, item_id: itemId });
    return (comments || []).map((c) => ({ id: c.id, by: c.by, author: c.author, body: c.body, at: toTs(c.created_at) }));
  },
  async addComment(token, itemId, engagementId, body) {
    await callPortal("add_comment", { token, engagement_id: engagementId, item_id: itemId, body });
  },

  // ---- periods: which months this portal covers ----
  async listPeriods(token, engagementId) {
    const { periods } = await callPortal("periods", { token, engagement_id: engagementId });
    return (periods || []).map(mapPeriod);
  },

  // ---- deliverables: what the firm has sent BACK to the client ----
  // Drafts are filtered out server-side, not here — a client-side filter
  // would still have put unreleased work on the wire.
  async listDeliverables(token, engagementId, periodId = null) {
    const { deliverables } = await callPortal("deliverables", {
      token, engagement_id: engagementId, period_id: periodId,
    });
    return (deliverables || []).map(mapDeliverable);
  },

  // Opening a file is what stamps viewed_at on the parent deliverable, so the
  // firm can tell "they were told" from "they actually looked".
  async deliverableFileUrl(token, fileId, engagementId) {
    const { url } = await callPortal("deliverable_file_url", {
      token, engagement_id: engagementId, file_id: fileId,
    });
    return url;
  },

  async ackDeliverable(token, deliverableId, engagementId) {
    await callPortal("ack_deliverable", {
      token, engagement_id: engagementId, deliverable_id: deliverableId,
    });
  },

  // "This isn't right" — the mirror of the firm returning a request item.
  // The note is required: a bare rejection tells the firm nothing.
  async requestDeliverableRevision(token, deliverableId, engagementId, note) {
    await callPortal("request_deliverable_revision", {
      token, engagement_id: engagementId, deliverable_id: deliverableId, note,
    });
  },

  async listDeliverableComments(token, deliverableId, engagementId) {
    const { comments } = await callPortal("list_deliverable_comments", {
      token, engagement_id: engagementId, deliverable_id: deliverableId,
    });
    return (comments || []).map((c) => ({ id: c.id, by: c.by, author: c.author, body: c.body, at: toTs(c.created_at) }));
  },
  async addDeliverableComment(token, deliverableId, engagementId, body) {
    await callPortal("add_deliverable_comment", {
      token, engagement_id: engagementId, deliverable_id: deliverableId, body,
    });
  },
};
