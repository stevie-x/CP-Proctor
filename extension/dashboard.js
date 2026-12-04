// CP Proctor — organizer dashboard. Shared helpers/config come from supabase.js.

const PAGE_SIZE = 1000;          // PostgREST default max rows per request
const MAX_PAGES = 20;
const MAX_RENDERED_ROWS = 500;
const MAX_LATENCY_SAMPLES = 50;

const $ = (id) => document.getElementById(id);

let currentSessionCode = null;
let refreshTimer = null;
let loading = false;               // skip a poll if the previous one is still in flight
let violationsById = new Map();
let lastCreatedAt = null;          // incremental polling cursor
let initialLoadDone = false;
let latencySamples = [];

function setStatus(msg) { $("lastUpdated").textContent = msg; }
// Postgres `timestamp without time zone` columns come back with NO "Z"/offset
// (e.g. "2026-12-03T18:36:45.123"). JS would parse that as LOCAL time, so in
// UTC+5:30 every latency looked 5.5h too large. Treat zone-less strings as UTC.
function parseTs(ts) {
  if (typeof ts !== "string") return new Date(ts);
  const hasZone = /(Z|[+-]\d{2}(:?\d{2})?)$/.test(ts);
  return new Date(hasZone ? ts : ts + "Z");
}
function formatTime(ts) { return parseTs(ts).toLocaleTimeString(); }

function stopPolling() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
}

function resetState() {
  violationsById = new Map();
  lastCreatedAt = null;
  initialLoadDone = false;
  latencySamples = [];
}

// Fetch every page of a PostgREST query (pathBase must already contain "?").
async function fetchPaged(pathBase) {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await authedFetch(`${pathBase}&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`);
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error("Unexpected response");
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return rows;
}

// Participants = session MEMBERS (the old code counted only users who already
// had a violation, so a clean participant was invisible).
function renderSummary(memberCount) {
  const userCounts = {};
  for (const v of violationsById.values()) {
    userCounts[v.user_email] = (userCounts[v.user_email] || 0) + 1;
  }
  const flaggedUsers = Object.values(userCounts).filter((c) => c >= KICK_THRESHOLD).length;
  const avgLatency = latencySamples.length
    ? (latencySamples.reduce((a, b) => a + b, 0) / latencySamples.length / 1000).toFixed(1)
    : null;

  // Only numbers go through innerHTML here — no user-controlled strings.
  $("summary").innerHTML = `
    <div class="card"><div class="num">${memberCount}</div><div class="label">Participants</div></div>
    <div class="card"><div class="num">${violationsById.size}</div><div class="label">Total Violations</div></div>
    <div class="card"><div class="num">${flaggedUsers}</div><div class="label">High Risk (${KICK_THRESHOLD}+ violations)</div></div>
    <div class="card"><div class="num">${avgLatency !== null ? avgLatency + "s" : "—"}</div><div class="label">Avg. flag delivery latency (this session)</div></div>
  `;
}

// Built with DOM + textContent: user_email and details.* are participant-controlled,
// so the old innerHTML rendering let a participant inject script into the
// organizer's dashboard.
function renderViolations(highlightIds) {
  const tbody = $("violationsBody");
  tbody.replaceChildren();

  if (violationsById.size === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "empty";
    td.textContent = "No violations recorded for this session";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  const sorted = [...violationsById.values()]
    .sort((a, b) => parseTs(b.created_at) - parseTs(a.created_at))
    .slice(0, MAX_RENDERED_ROWS);

  for (const v of sorted) {
    const tr = document.createElement("tr");
    if (highlightIds.has(v.id)) tr.className = "new-row";

    const tdUser = document.createElement("td");
    tdUser.textContent = v.user_email;

    const tdType = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `badge ${safeClass(v.violation_type)}`;
    badge.textContent = v.violation_type;
    tdType.appendChild(badge);

    const tdDetails = document.createElement("td");
    const d = v.details || {};
    tdDetails.textContent = d.reason || d.url || "-";

    const tdTime = document.createElement("td");
    tdTime.textContent = formatTime(v.created_at);

    tr.append(tdUser, tdType, tdDetails, tdTime);
    tbody.appendChild(tr);
  }
}

async function loadSession(code, { silent = false, reset = false } = {}) {
  if (loading) return;
  loading = true;

  try {
    const user = await getStoredUser();
    if (!user) {
      setStatus("Sign in as the organizer via the extension popup first — the dashboard needs your session to read violations.");
      return;
    }

    const enc = encodeURIComponent(code);

    if (reset) {
      resetState();
      // RLS returns [] (not 403) for someone else's session, so check ownership explicitly.
      const own = await authedFetch(`sessions?code=eq.${enc}&select=code`);
      if (own.status === 401) {
        setStatus("Session expired — sign in again from the extension popup.");
        stopPolling();
        return;
      }
      const ownRows = own.ok ? await own.json() : [];
      if (!Array.isArray(ownRows) || ownRows.length === 0) {
        setStatus("No session with that code that you organize.");
        currentSessionCode = null;
        stopPolling();
        renderSummary(0);
        renderViolations(new Set());
        return;
      }
    }

    // Incremental: only rows at/after the cursor (overlap is deduped by id below).
    const since = lastCreatedAt ? `&created_at=gte.${encodeURIComponent(lastCreatedAt)}` : "";
    const [fresh, memberRows] = await Promise.all([
      fetchPaged(`violations?session_code=eq.${enc}&select=*&order=created_at.asc,id.asc${since}`),
      fetchPaged(`session_members?session_code=eq.${enc}&select=user_email&order=user_email.asc`)
    ]);

    const now = Date.now();
    const newIds = new Set();
    for (const v of fresh) {
      if (violationsById.has(v.id)) continue;
      violationsById.set(v.id, v);
      newIds.add(v.id);

      // Latency only for rows discovered AFTER the initial backfill. Counting the
      // backfill made the metric "age of old data", not delivery latency.
      if (initialLoadDone) {
        const t = parseTs(v.created_at).getTime();
        if (!Number.isNaN(t)) {
          latencySamples.push(Math.max(0, now - t));
          if (latencySamples.length > MAX_LATENCY_SAMPLES) latencySamples.shift();
        }
      }
    }
    if (fresh.length) lastCreatedAt = fresh[fresh.length - 1].created_at;

    // Highlight genuinely new rows (the old code recorded IDs as "known" BEFORE
    // rendering, so nothing was ever highlighted).
    renderSummary(memberRows.length);
    renderViolations(initialLoadDone ? newIds : new Set());
    initialLoadDone = true;

    setStatus("Last updated " + new Date().toLocaleTimeString() + (silent ? " (auto)" : ""));
  } catch (err) {
    if (err && err.status === 401) {
      setStatus("Session expired — sign in again from the extension popup.");
      stopPolling();
    } else if (err && err.message === "NOT_SIGNED_IN") {
      setStatus("Sign in as the organizer via the extension popup first.");
    } else if (!silent) {
      setStatus("Failed to load — check the session code and your connection.");
    }
  } finally {
    loading = false;
  }
}

function scheduleAutoRefresh() {
  stopPolling();
  if (!$("autoRefreshToggle").checked || !currentSessionCode) return;

  const intervalMs = parseInt($("refreshInterval").value, 10);
  refreshTimer = setInterval(() => {
    if (document.hidden) return; // don't poll for a tab nobody is looking at
    if (currentSessionCode) loadSession(currentSessionCode, { silent: true });
  }, intervalMs);
}

$("loadBtn").addEventListener("click", async () => {
  const code = $("sessionCodeInput").value.trim().toUpperCase();
  if (!SESSION_CODE_RE.test(code)) {
    setStatus("Enter a valid session code.");
    return;
  }
  currentSessionCode = code;
  await loadSession(code, { reset: true });
  scheduleAutoRefresh();
});

$("refreshBtn").addEventListener("click", () => {
  if (currentSessionCode) loadSession(currentSessionCode);
});

$("autoRefreshToggle").addEventListener("change", scheduleAutoRefresh);
$("refreshInterval").addEventListener("change", scheduleAutoRefresh);