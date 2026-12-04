// CP Proctor — popup. Shared helpers/config come from supabase.js.

const $ = (id) => document.getElementById(id);
const show = (id, display = "block") => { $(id).style.display = display; };
const hide = (id) => { $(id).style.display = "none"; };
const setJoinStatus = (msg) => { $("joinStatus").textContent = msg; };

async function getActiveSession() {
  const { activeSession } = await chrome.storage.local.get("activeSession");
  return activeSession;
}

async function refreshUI() {
  const user = await getStoredUser();
  const activeSession = await getActiveSession();

  hide("signedOutState");
  hide("noSessionState");
  hide("activeSessionState");
  hide("adminControls");
  hide("userControls");

  if (!user) {
    hide("userBar");
    show("signedOutState");
    return;
  }

  show("userBar", "flex");
  $("userEmail").textContent = `${user.email} (${user.role || "user"})`;

  if (activeSession) {
    show("activeSessionState");
    $("activeSessionCode").textContent = activeSession;
  } else {
    show("noSessionState");
    // NOTE: role comes from user-editable signup metadata, so it only decides
    // which buttons to SHOW. Real authorization is the `admins` table + RLS.
    show(user.role === "admin" ? "adminControls" : "userControls");
  }
}

$("openLoginBtn")?.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("login.html") });
});

$("signOutBtn")?.addEventListener("click", async () => {
  chrome.runtime.sendMessage({ type: "LEAVE_SESSION" }); // clears session state + closes webcam tab
  await chrome.storage.local.remove(["user"]);
  refreshUI();
});

$("leaveSessionBtn")?.addEventListener("click", async () => {
  chrome.runtime.sendMessage({ type: "LEAVE_SESSION" });
  await chrome.storage.local.remove(["activeSession", "contestActive", "contestOrigin", "kicked", "violationCount", "webcamTabId"]);
  refreshUI();
});

$("createSessionBtn")?.addEventListener("click", async () => {
  const user = await getStoredUser();
  if (!user) { setJoinStatus("Sign in first."); return; }

  try {
    // Random codes can (rarely) collide with an existing primary key → 409. Retry.
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateSessionCode();
      const res = await authedFetch("sessions", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ code, admin_email: user.email })
      });

      if (res.ok) {
        await chrome.storage.local.set({ activeSession: code, violationCount: 0, kicked: false });
        refreshUI();
        return;
      }
      if (res.status === 409) continue; // code collision, try another
      if (res.status === 401 || res.status === 403) {
        setJoinStatus("Your account isn't authorized to create sessions. Ask the project owner to add your email to the admins table.");
        return;
      }
      break;
    }
    setJoinStatus("Could not create session — try again.");
  } catch (err) {
    setJoinStatus("Could not create session — check your connection and try again.");
  }
});

$("joinSessionBtn")?.addEventListener("click", async () => {
  const user = await getStoredUser();
  if (!user) { setJoinStatus("Sign in first."); return; }

  const code = $("joinCodeInput").value.trim().toUpperCase();
  if (!SESSION_CODE_RE.test(code)) {
    setJoinStatus("Enter a valid session code first.");
    return;
  }

  try {
    // Idempotent join: rejoining the same session must not create duplicate
    // membership rows (needs the unique constraint from supabase_rls.sql).
    const res = await authedFetch("session_members?on_conflict=session_code,user_email", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify({ session_code: code, user_email: user.email })
    });

    if (!res.ok) {
      setJoinStatus(res.status === 409 ? "No session with that code." : "Failed to join — check the code and try again.");
      return;
    }

    // Derive kick state from the SERVER, so leaving and rejoining can't reset
    // your violation count.
    let count = 0;
    const vr = await authedFetch(
      `violations?session_code=eq.${encodeURIComponent(code)}&user_email=eq.${encodeURIComponent(user.email)}&select=id`
    );
    if (vr.ok) {
      const rows = await vr.json();
      if (Array.isArray(rows)) count = rows.length;
    }

    await chrome.storage.local.set({
      activeSession: code,
      violationCount: count,
      kicked: count >= KICK_THRESHOLD,
      contestActive: false
    });
    setJoinStatus(count >= KICK_THRESHOLD ? "Joined, but you were previously removed from this session." : "");
    refreshUI();
  } catch (err) {
    setJoinStatus("Could not reach the server — check your connection.");
  }
});

refreshUI();

// ===== Event log =====
function formatTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString();
}

// Built with textContent: event.data contains page titles/URLs, which are
// attacker-controlled. Rendering them via innerHTML was XSS in the extension.
function renderEvents(events) {
  const container = $("events");
  container.replaceChildren();

  if (events.length === 0) {
    const p = document.createElement("p");
    p.textContent = "No events yet.";
    container.appendChild(p);
    return;
  }

  [...events].reverse().slice(0, 100).forEach((event) => {
    const div = document.createElement("div");
    div.className = `event ${safeClass(event.type)}`;

    const strong = document.createElement("strong");
    strong.textContent = event.type;
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = ` — ${formatTime(event.timestamp)}`;
    const data = document.createElement("div");
    data.textContent = JSON.stringify(event.data);

    div.append(strong, time, data);
    container.appendChild(div);
  });
}

chrome.storage.local.get(["events"], (result) => renderEvents(result.events || []));

$("clear").addEventListener("click", () => {
  chrome.storage.local.set({ events: [] });
  renderEvents([]);
});