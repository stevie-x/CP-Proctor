// CP Proctor — content script (runs on every page, but only MONITORS while a
// contest is active; nothing is collected outside a contest).

const BTN_ID = "cp-proctor-start-btn";
const KEYSTROKE_BATCH_MS = 5000;

let contestActive = false;
let activeSession = null;
let kicked = false;

function safeSend(message) {
  try {
    const p = chrome.runtime.sendMessage(message);
    if (p && p.catch) p.catch(() => {});
  } catch (e) { /* extension was reloaded/updated; this page needs a refresh */ }
}

// ===== State sync =====
function applyState(state) {
  if ("contestActive" in state) contestActive = !!state.contestActive;
  if ("activeSession" in state) activeSession = state.activeSession || null;
  if ("kicked" in state) kicked = !!state.kicked;
  syncStartButton();
}

try {
  chrome.storage.local.get(["contestActive", "activeSession", "kicked"], (r) => applyState(r || {}));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const patch = {};
    for (const key of ["contestActive", "activeSession", "kicked"]) {
      if (changes[key]) patch[key] = changes[key].newValue;
    }
    applyState(patch);
  });
} catch (e) { /* extension context invalidated */ }

// ===== Start button (only shown when you've joined a session and aren't mid-contest) =====
function syncStartButton() {
  const existing = document.getElementById(BTN_ID);
  const shouldShow = !!activeSession && !contestActive && !kicked && !!document.body;
  if (shouldShow && !existing) createStartButton();
  else if (!shouldShow && existing) existing.remove();
}

function createStartButton() {
  const btn = document.createElement("button");
  btn.id = BTN_ID;
  btn.textContent = "Start Contest (Enter Fullscreen)";
  btn.style.cssText = `
    position: fixed; top: 20px; right: 20px; z-index: 999998;
    padding: 14px 24px; font-size: 15px; font-weight: bold;
    background: #569cd6; color: white; border: none; border-radius: 8px;
    cursor: pointer; font-family: Arial, sans-serif;
    box-shadow: 0 4px 12px rgba(0,0,0,0.3);
  `;

  btn.addEventListener("click", () => {
    if (!activeSession) {
      alert("You must join a session before starting the contest. Open the CP Proctor extension and enter a session code.");
      return;
    }
    if (kicked) {
      alert("You were removed from this contest for too many proctoring violations and can't restart it. Contact your organizer.");
      return;
    }
    document.documentElement.requestFullscreen()
      .then(() => {
        btn.remove();
        safeSend({ type: "CONTEST_STARTED", data: { url: window.location.href } });
        safeSend({ type: "OPEN_WEBCAM" });
      })
      .catch((err) => alert("Could not enter fullscreen: " + (err && err.message ? err.message : err)));
  });

  document.body.appendChild(btn);
}

// ===== Activity signals (privacy: key VALUES are never captured, only counts/timing) =====
let keyCount = 0;
let lastKeyTime = null;
let intervalSum = 0;
let intervalN = 0;

document.addEventListener("keydown", () => {
  if (!contestActive) return;
  const now = Date.now();
  if (lastKeyTime !== null) { intervalSum += now - lastKeyTime; intervalN++; }
  lastKeyTime = now;
  keyCount++;
}, true);

setInterval(() => {
  if (contestActive && keyCount > 0) {
    safeSend({
      type: "KEYSTROKE_BATCH",
      data: {
        count: keyCount,
        mean_interval_ms: intervalN ? Math.round(intervalSum / intervalN) : null,
        window_ms: KEYSTROKE_BATCH_MS
      }
    });
  }
  keyCount = 0; intervalSum = 0; intervalN = 0;
}, KEYSTROKE_BATCH_MS);

document.addEventListener("visibilitychange", () => {
  if (!contestActive) return;
  safeSend({ type: "VISIBILITY_CHANGE", data: { hidden: document.hidden, url: window.location.href } });
});

document.addEventListener("paste", (e) => {
  if (!contestActive) return;
  const text = (e.clipboardData && e.clipboardData.getData("text")) || "";
  safeSend({ type: "PASTE_EVENT", data: { length: text.length, url: window.location.href } });
});

// ===== Kick screen =====
function showKickedScreen() {
  contestActive = false; // so the fullscreen exit below isn't treated as a violation
  removeLockdownOverlay();
  document.body.innerHTML = "";
  const overlay = document.createElement("div");
  overlay.style.cssText = `
    position: fixed; top: 0; left: 0; width: 100vw; height: 100vh;
    background: #000; color: #f44747; z-index: 999999;
    display: flex; flex-direction: column; align-items: center;
    justify-content: center; font-family: Arial, sans-serif; text-align: center;
  `;
  const h1 = document.createElement("h1");
  h1.textContent = "You have been removed from the contest";
  const p = document.createElement("p");
  p.style.color = "#ccc";
  p.textContent = "Too many proctoring violations were detected.";
  overlay.append(h1, p);
  document.body.appendChild(overlay);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

chrome.runtime.onMessage.addListener((message) => {
  if (message && message.type === "KICKED") showKickedScreen();
});

// ===== Fullscreen lockdown =====
function createLockdownOverlay() {
  if (document.getElementById("cp-proctor-overlay") || !document.body) return;

  const overlay = document.createElement("div");
  overlay.id = "cp-proctor-overlay";
  overlay.style.cssText = `
    position: fixed; top: 0; left: 0; width: 100vw; height: 100vh;
    background: rgba(0,0,0,0.95); color: white; z-index: 999999;
    display: flex; flex-direction: column; align-items: center;
    justify-content: center; font-family: Arial, sans-serif; text-align: center;
  `;
  const h1 = document.createElement("h1");
  h1.style.color = "#f44747";
  h1.textContent = "Fullscreen Required";
  const p = document.createElement("p");
  p.textContent = "You exited fullscreen mode. This has been reported.";
  const btn = document.createElement("button");
  btn.textContent = "Re-enter Fullscreen";
  btn.style.cssText = `
    padding: 12px 24px; font-size: 16px; background: #569cd6; color: white;
    border: none; border-radius: 6px; cursor: pointer; margin-top: 16px;
  `;
  btn.addEventListener("click", () => document.documentElement.requestFullscreen().catch(() => {}));
  overlay.append(h1, p, btn);
  document.body.appendChild(overlay);
}

function removeLockdownOverlay() {
  const overlay = document.getElementById("cp-proctor-overlay");
  if (overlay) overlay.remove();
}

document.addEventListener("fullscreenchange", () => {
  if (document.fullscreenElement) {
    removeLockdownOverlay();
    return;
  }
  if (!contestActive) { removeLockdownOverlay(); return; } // not our contest — ignore (e.g. a video)
  safeSend({ type: "FULLSCREEN_EXIT", data: { url: window.location.href } });
  createLockdownOverlay();
});