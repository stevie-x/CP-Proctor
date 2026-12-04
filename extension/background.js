// CP Proctor — background service worker.
// Shared config + authedFetch (token refresh) live in supabase.js.
importScripts("supabase.js");

const MAX_EVENTS = 500;            // cap on the local event log
const MAX_PENDING = 100;           // cap on the offline violation retry queue
const URL_VIOLATION_DEDUPE_MS = 3000;
const FLUSH_ALARM = "flushPending";
const OWN_EXTENSION_ORIGIN = `chrome-extension://${chrome.runtime.id}/`;

// Keys cleared whenever a participant leaves a session / signs out.
const SESSION_STATE_KEYS = [
  "activeSession", "contestActive", "contestOrigin",
  "kicked", "violationCount", "webcamTabId"
];

// ---------------------------------------------------------------------------
// Local event log. Writes are serialized (the old read-modify-write could lose
// events when two fired at once) and capped so storage can't grow unbounded.
// ---------------------------------------------------------------------------
let eventChain = Promise.resolve();

function logEvent(type, data) {
  const event = { type, timestamp: Date.now(), data };
  eventChain = eventChain
    .then(async () => {
      const { events = [] } = await chrome.storage.local.get("events");
      events.push(event);
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
      await chrome.storage.local.set({ events });
    })
    .catch((err) => console.error("[CP Proctor] logEvent failed:", err));
}

// ---------------------------------------------------------------------------
// Violation pipeline. Everything that touches the persisted violation counter
// or the retry queue runs through serialize() so there are no races.
// ---------------------------------------------------------------------------
let violationChain = Promise.resolve();

function serialize(fn) {
  violationChain = violationChain
    .then(fn)
    .catch((err) => console.error("[CP Proctor] violation pipeline error:", err));
  return violationChain;
}

// Returns "ok" | "retry" (transient: network / auth / 5xx / 429) | "rejected".
async function deliver(item) {
  let res;
  try {
    res = await authedFetch("violations", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(item)
    });
  } catch (err) {
    return "retry"; // offline, or NOT_SIGNED_IN
  }
  if (res.ok) return "ok";
  if (res.status === 401 || res.status === 429 || res.status >= 500) return "retry";

  // fetch() doesn't reject on 4xx — surface why the server said no.
  const body = await res.text().catch(() => "");
  console.error(`[CP Proctor] Violation REJECTED by server (${res.status}): ${body}`);
  return "rejected";
}

async function enqueuePending(item) {
  const { pendingViolations = [] } = await chrome.storage.local.get("pendingViolations");
  pendingViolations.push(item);
  if (pendingViolations.length > MAX_PENDING) {
    pendingViolations.splice(0, pendingViolations.length - MAX_PENDING);
  }
  await chrome.storage.local.set({ pendingViolations });
}

async function flushPending() {
  const { pendingViolations = [] } = await chrome.storage.local.get("pendingViolations");
  if (pendingViolations.length === 0) return;

  let i = 0;
  for (; i < pendingViolations.length; i++) {
    if ((await deliver(pendingViolations[i])) === "retry") break; // keep this + the rest
  }
  await chrome.storage.local.set({ pendingViolations: pendingViolations.slice(i) });
}

async function kick() {
  const { webcamTabId } = await chrome.storage.local.get("webcamTabId");
  // Clear webcamTabId FIRST so closing the webcam tab below isn't itself a violation.
  await chrome.storage.local.set({ contestActive: false, kicked: true, webcamTabId: null });
  if (webcamTabId != null) chrome.tabs.remove(webcamTabId).catch(() => {});

  const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, { type: "KICKED" }).catch(() => {}); // tab may have closed
  }
}

async function handleViolation(type, details) {
  const st = await chrome.storage.local.get(["user", "activeSession", "contestActive", "violationCount"]);
  // Authoritative gate: nothing is a violation outside an active contest.
  if (!st.contestActive || !st.user || !st.activeSession) return;

  // Count at DETECTION time, persisted: a flaky network must not buy immunity,
  // and a service-worker restart must not reset the counter.
  const count = (st.violationCount || 0) + 1;
  await chrome.storage.local.set({ violationCount: count });

  const item = {
    session_code: st.activeSession,
    user_email: st.user.email,
    violation_type: type,
    details: details || {}
  };
  if ((await deliver(item)) === "retry") await enqueuePending(item);

  if (count >= KICK_THRESHOLD) await kick();
}

function reportViolation(type, details) {
  return serialize(() => handleViolation(type, details));
}

chrome.alarms.get(FLUSH_ALARM, (existing) => {
  if (!existing) chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: 0.5 });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FLUSH_ALARM) serialize(flushPending);
});
serialize(flushPending); // try once whenever the worker wakes up

// ---------------------------------------------------------------------------
// Tab / URL enforcement (only while a contest is active)
// ---------------------------------------------------------------------------
let lastUrlViolation = { url: null, at: 0 };

function isOwnExtensionPage(url) {
  return typeof url === "string" && url.startsWith(OWN_EXTENSION_ORIGIN);
}

// Compare against the origin captured when the contest started (not a
// hardcoded domain) and exempt only THIS extension's own pages.
async function onTabSeen(type, tab) {
  const st = await chrome.storage.local.get(["contestActive", "contestOrigin"]);
  if (!st.contestActive) return; // never log browsing outside a contest

  logEvent(type, { url: tab.url, title: tab.title });

  const url = tab.url;
  if (!url || isOwnExtensionPage(url)) return;

  let sameOrigin = false;
  if (st.contestOrigin) {
    try { sameOrigin = new URL(url).origin === st.contestOrigin; } catch (e) { sameOrigin = false; }
  }
  if (sameOrigin) return;

  // onActivated + onUpdated can both fire for one navigation — count it once.
  const now = Date.now();
  if (lastUrlViolation.url === url && now - lastUrlViolation.at < URL_VIOLATION_DEDUPE_MS) return;
  lastUrlViolation = { url, at: now };

  const details = {
    url,
    contest_origin: st.contestOrigin,
    reason: "Navigated away from the contest page during an active contest"
  };
  logEvent("URL_VIOLATION", details);
  await reportViolation("URL_VIOLATION", details);
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await onTabSeen("TAB_SWITCH", tab);
  } catch (e) { /* tab closed between event and get */ }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete") onTabSeen("URL_CHANGE", tab).catch(() => {});
});

// Closing the webcam monitor tab used to silently disable all face checks.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const st = await chrome.storage.local.get(["webcamTabId", "contestActive"]);
  if (st.webcamTabId == null || st.webcamTabId !== tabId) return;
  await chrome.storage.local.set({ webcamTabId: null });
  if (st.contestActive) {
    const details = { reason: "Webcam monitor tab was closed during an active contest" };
    logEvent("WEBCAM_CLOSED", details);
    await reportViolation("WEBCAM_CLOSED", details);
  }
});

// ---------------------------------------------------------------------------
// Messages from content.js / webcam.js / popup.js
// ---------------------------------------------------------------------------
function isFromOwnExtensionPage(sender) {
  return sender && sender.id === chrome.runtime.id && isOwnExtensionPage(sender.url);
}

async function handleMessage(message, sender) {
  const type = message && message.type;
  if (!type) return;
  const st = await chrome.storage.local.get(["contestActive", "kicked", "webcamTabId"]);

  switch (type) {
    case "CONTEST_STARTED": {
      if (st.kicked) return; // a kicked user can't restart
      let origin = null;
      try { origin = new URL(message.data.url).origin; } catch (e) { origin = null; }
      await chrome.storage.local.set({ contestActive: true, contestOrigin: origin });
      logEvent(type, message.data);
      return;
    }

    case "OPEN_WEBCAM": {
      if (st.kicked) return;
      if (st.webcamTabId != null) {
        const oldId = st.webcamTabId;
        await chrome.storage.local.set({ webcamTabId: null }); // not a violation
        chrome.tabs.remove(oldId).catch(() => {});
      }
      const tab = await chrome.tabs.create({ url: chrome.runtime.getURL("webcam.html") });
      await chrome.storage.local.set({ webcamTabId: tab.id });
      return;
    }

    case "FULLSCREEN_EXIT": {
      // Previously reported for ANY fullscreen exit on ANY page (e.g. a YouTube
      // video) as long as the user was in a session. Now: only during a contest.
      if (!st.contestActive) return;
      const details = { reason: "Exited fullscreen during active contest", url: message.data && message.data.url };
      logEvent("LOCKDOWN_VIOLATION", details);
      await reportViolation("LOCKDOWN_VIOLATION", details);
      return;
    }

    case "FACE_NO_FACE_VIOLATION":
    case "FACE_MULTIPLE_VIOLATION":
    case "GAZE_VIOLATION":
    case "CAMERA_LOST": {
      if (!isFromOwnExtensionPage(sender) || !st.contestActive) return;
      logEvent(type, message.data);
      await reportViolation(type, message.data);
      return;
    }

    case "KEYSTROKE_BATCH":
    case "VISIBILITY_CHANGE":
    case "PASTE_EVENT": {
      if (st.contestActive) logEvent(type, message.data);
      return;
    }

    case "LEAVE_SESSION": {
      const oldId = st.webcamTabId;
      await chrome.storage.local.remove(SESSION_STATE_KEYS);
      if (oldId != null) chrome.tabs.remove(oldId).catch(() => {});
      return;
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender) => {
  handleMessage(message, sender).catch((err) => console.error("[CP Proctor] message handler error:", err));
  // no async response
});