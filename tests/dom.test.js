const { JSDOM } = require("jsdom"); const fs = require("fs"); const assert = require("assert");
const dir = require("path").join(__dirname, "..", "extension") + "/";
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function page(html, scripts, { fetchImpl, store }) {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "chrome-extension://EXT/page.html" });
  const w = dom.window;
  w.crypto = require("crypto").webcrypto;
  w.chrome = { runtime: { sendMessage() {}, getURL: p => p },
    storage: { local: {
      get: (k, cb) => { const o = {}; for (const x of [].concat(k)) if (x in store) o[x] = store[x]; if (cb) cb(o); else return Promise.resolve(o); },
      set: async (o) => Object.assign(store, o), remove: async () => {} } },
    tabs: { create() {} } };
  w.fetch = fetchImpl;
  const vm = require("vm"); const ctx = dom.getInternalVMContext();
  for (const s of scripts) new vm.Script(fs.readFileSync(dir + s, "utf8"), { filename: s }).runInContext(ctx);
  return dom;
}

(async () => {
  // ---- Dashboard ----
  const dashHtml = `<div id=summary></div><table><tbody id=violationsBody></tbody></table><div id=lastUpdated></div>
    <input id=autoRefreshToggle type=checkbox><select id=refreshInterval><option value=5000 selected>5</option></select>
    <input id=sessionCodeInput><button id=loadBtn></button><button id=refreshBtn></button>`;
  const store = { user: { email: "org@x.com", token: "T", refreshToken: "R" } };
  const t0 = Date.now();
  const rows = [
    { id: "1", user_email: "<img src=x onerror=window.__pwned=1>@x.com", violation_type: "GAZE_VIOLATION\" onmouseover=\"1", details: { reason: "<script>window.__pwned=1</script>" }, created_at: new Date(t0 - 60000).toISOString() },
    { id: "2", user_email: "b@x.com", violation_type: "URL_VIOLATION", details: { url: "https://x" }, created_at: new Date(t0 - 50000).toISOString() },
  ];
  const urls = [];
  let violationsCalls = 0;
  const fetchImpl = async (url) => {
    urls.push(url);
    const json = async () => {
      if (url.includes("/sessions?")) return [{ code: "ABC123" }];
      if (url.includes("/session_members?")) return [{ user_email: "a" }, { user_email: "b" }, { user_email: "c" }];
      if (url.includes("/violations?")) { violationsCalls++;
        if (violationsCalls === 1) return rows;
        return [rows[1], { id: "3", user_email: "c@x.com", violation_type: "CAMERA_LOST", details: { reason: "r" }, created_at: new Date(Date.now() - 2000).toISOString() }]; }
      return [];
    };
    return { ok: true, status: 200, json };
  };
  const dom = page(dashHtml, ["supabase.js", "dashboard.js"], { fetchImpl, store });
  const d = dom.window.document;
  d.getElementById("sessionCodeInput").value = "abc123";
  d.getElementById("loadBtn").click(); await sleep(100);

  assert(!dom.window.__pwned, "no script executed");
  assert.strictEqual(d.querySelectorAll("#violationsBody img, #violationsBody script").length, 0, "no injected elements");
  assert.strictEqual(d.querySelectorAll("#violationsBody tr").length, 2);
  assert(d.getElementById("summary").textContent.includes("3Participants"), "participants = members (3), not users with violations (2)");
  assert.strictEqual(d.querySelectorAll(".new-row").length, 0, "no highlight on initial load");
  console.log("PASS dashboard: XSS payloads inert, participants from members, no initial highlight");

  d.getElementById("refreshBtn").click(); await sleep(100);
  const lastViolationsUrl = urls.filter(u => u.includes("/violations?")).pop();
  assert(lastViolationsUrl.includes("created_at=gte."), "second poll is incremental");
  assert.strictEqual(d.querySelectorAll("#violationsBody tr").length, 3, "deduped merge: 3 rows, not 4");
  assert.strictEqual(d.querySelectorAll(".new-row").length, 1, "exactly the new row is highlighted");
  assert(/\d+\.\ds/.test(d.getElementById("summary").textContent), "latency measured from the new row only");
  console.log("PASS dashboard: incremental poll, dedupe by id, new-row highlight, latency only for new rows");

  // ---- Popup event log XSS ----
  const popHtml = `<div id=events></div><button id=clear></button><div id=signedOutState></div><div id=noSessionState></div>
   <div id=activeSessionState></div><div id=userBar></div><span id=userEmail></span><span id=activeSessionCode></span>
   <div id=adminControls></div><div id=userControls></div><div id=joinStatus></div>`;
  const store2 = { events: [{ type: "URL_CHANGE\"><img src=x onerror=window.__pwned=1>", timestamp: Date.now(), data: { title: "<img src=x onerror=window.__pwned=1>" } }] };
  const dom2 = page(popHtml, ["supabase.js", "popup.js"], { fetchImpl: async () => ({}), store: store2 });
  await sleep(50);
  assert(!dom2.window.__pwned); assert.strictEqual(dom2.window.document.querySelectorAll("#events img").length, 0);
  console.log("PASS popup: malicious page title rendered as text");
  console.log("ALL DOM TESTS PASSED"); process.exit(0);
})().catch(e => { console.error("TEST FAILED:", e); process.exit(1); });