const vm = require("vm"), fs = require("fs"), assert = require("assert");
const dir = require("path").join(__dirname, "..", "extension") + "/";

function makeEnv({ fetchImpl }) {
  const store = {};
  const listeners = { msg: null, alarm: null, removed: null, activated: null, updated: null };
  const sentToTabs = [], removedTabs = [];
  let nextTabId = 100;
  const chrome = {
    runtime: { id: "EXTID", getURL: (p) => `chrome-extension://EXTID/${p}`, onMessage: { addListener: (f) => listeners.msg = f } },
    storage: { local: {
      get: async (keys) => { if (typeof keys === "string") keys=[keys]; const o={}; for (const k of (keys||Object.keys(store))) if (k in store) o[k]=JSON.parse(JSON.stringify(store[k])); return o; },
      set: async (o) => { for (const k in o) store[k] = JSON.parse(JSON.stringify(o[k])); },
      remove: async (ks) => { for (const k of [].concat(ks)) delete store[k]; }
    }},
    alarms: { get: (n, cb) => cb(undefined), create: () => {}, onAlarm: { addListener: (f) => listeners.alarm = f } },
    tabs: {
      onActivated: { addListener: (f) => listeners.activated = f },
      onUpdated: { addListener: (f) => listeners.updated = f },
      onRemoved: { addListener: (f) => listeners.removed = f },
      get: async (id) => ({ id, url: "https://evil.example/", title: "t" }),
      create: async () => ({ id: nextTabId++ }),
      remove: async (id) => { removedTabs.push(id); },
      query: async () => [{ id: 1 }, { id: 2 }],
      sendMessage: async (id, m) => { sentToTabs.push([id, m.type]); }
    }
  };
  const ctx = { chrome, console: { log(){}, warn(){}, error(){} }, fetch: fetchImpl, crypto: require("crypto").webcrypto, URL, setTimeout, Promise, JSON, Uint8Array };
  ctx.self = ctx;
  vm.createContext(ctx);
  ctx.importScripts = (f) => vm.runInContext(fs.readFileSync(dir + f, "utf8"), ctx, { filename: f });
  vm.runInContext(fs.readFileSync(dir + "background.js", "utf8"), ctx, { filename: "background.js" });
  const send = async (message, sender = { id: "EXTID", url: "chrome-extension://EXTID/webcam.html" }) => {
    listeners.msg(message, sender); await new Promise(r => setTimeout(r, 30));
  };
  return { store, send, listeners, sentToTabs, removedTabs, ctx };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  // ---- 1. authedFetch: 401 -> single refresh -> retry; concurrent calls share one refresh ----
  {
    let refreshCalls = 0; const seenTokens = [];
    const fetchImpl = async (url, opts) => {
      if (url.includes("grant_type=refresh_token")) { refreshCalls++; await sleep(20); return { ok: true, status: 200, json: async () => ({ access_token: "NEW", refresh_token: "R2" }) }; }
      const tok = opts.headers.Authorization.replace("Bearer ", ""); seenTokens.push(tok);
      return { ok: tok === "NEW", status: tok === "NEW" ? 200 : 401, text: async () => "" };
    };
    const e = makeEnv({ fetchImpl });
    e.store.user = { email: "a@x.com", token: "OLD", refreshToken: "R1" };
    const [r1, r2, r3] = await Promise.all([1,2,3].map(() => e.ctx.authedFetch("violations")));
    assert(r1.ok && r2.ok && r3.ok, "all three retried successfully");
    assert.strictEqual(refreshCalls, 1, "single-flight refresh");
    assert.strictEqual(e.store.user.token, "NEW"); assert.strictEqual(e.store.user.refreshToken, "R2");
    console.log("PASS authedFetch: 401 -> one shared refresh -> retry");
  }

  // ---- 2. contest gating, counting, persisted counter, kick at 3 ----
  {
    const posts = [];
    const fetchImpl = async (url, opts) => { posts.push(JSON.parse(opts.body)); return { ok: true, status: 201, text: async () => "" }; };
    const e = makeEnv({ fetchImpl });
    e.store.user = { email: "p@x.com", token: "T", refreshToken: "R" };
    e.store.activeSession = "ABC123"; e.store.violationCount = 0;

    await e.send({ type: "FULLSCREEN_EXIT", data: { url: "https://yt" } }, { id: "EXTID", url: "https://yt" });
    assert.strictEqual(posts.length, 0, "fullscreen exit outside a contest is ignored");

    await e.send({ type: "CONTEST_STARTED", data: { url: "https://contest.example/p1" } }, { id: "EXTID", url: "https://contest.example/p1" });
    assert.strictEqual(e.store.contestActive, true); assert.strictEqual(e.store.contestOrigin, "https://contest.example");

    await e.send({ type: "OPEN_WEBCAM" }, { id: "EXTID", url: "https://contest.example/p1" });
    assert.strictEqual(e.store.webcamTabId, 100);

    // spoofed webcam violation from a web page is ignored
    await e.send({ type: "GAZE_VIOLATION", data: {} }, { id: "EXTID", url: "https://evil.example/" });
    assert.strictEqual(posts.length, 0, "webcam violation from a non-extension page is ignored");

    await e.send({ type: "GAZE_VIOLATION", data: { reason: "x" } });
    await e.send({ type: "FULLSCREEN_EXIT", data: { url: "u" } }, { id: "EXTID", url: "https://contest.example/p1" });
    assert.strictEqual(posts.length, 2); assert.strictEqual(e.store.violationCount, 2);
    assert.strictEqual(posts[1].violation_type, "LOCKDOWN_VIOLATION");
    assert.strictEqual(e.store.kicked, undefined);

    await e.send({ type: "FACE_NO_FACE_VIOLATION", data: {} });
    assert.strictEqual(e.store.violationCount, 3);
    assert.strictEqual(e.store.kicked, true); assert.strictEqual(e.store.contestActive, false);
    assert.deepStrictEqual(e.removedTabs, [100], "webcam tab closed on kick");
    assert(e.sentToTabs.some(([, t]) => t === "KICKED"));

    // webcam tab removal after kick is NOT a violation; further violations ignored
    await e.listeners.removed(100); await sleep(20);
    await e.send({ type: "GAZE_VIOLATION", data: {} });
    assert.strictEqual(posts.length, 3, "no violations after kick");

    // kicked user can't restart
    await e.send({ type: "CONTEST_STARTED", data: { url: "https://contest.example/p1" } });
    assert.strictEqual(e.store.contestActive, false);
    console.log("PASS gating, counting, spoof rejection, kick at 3, no restart");
  }

  // ---- 3. closing webcam tab during contest = violation; URL dedupe ----
  {
    const posts = [];
    const fetchImpl = async (url, opts) => { posts.push(JSON.parse(opts.body)); return { ok: true, status: 201, text: async () => "" }; };
    const e = makeEnv({ fetchImpl });
    e.store.user = { email: "p@x.com", token: "T", refreshToken: "R" };
    e.store.activeSession = "ABC123"; e.store.violationCount = 0;
    await e.send({ type: "CONTEST_STARTED", data: { url: "https://contest.example/p1" } }, { id: "EXTID", url: "https://contest.example/" });
    await e.send({ type: "OPEN_WEBCAM" }, { id: "EXTID", url: "https://contest.example/" });
    await e.listeners.removed(100); await sleep(50);
    assert.strictEqual(posts.length, 1); assert.strictEqual(posts[0].violation_type, "WEBCAM_CLOSED");

    // same off-origin URL seen via onActivated then onUpdated -> counted once
    await e.listeners.activated({ tabId: 5 }); await sleep(30);
    await e.listeners.updated(5, { status: "complete" }, { url: "https://evil.example/", title: "t" }); await sleep(30);
    assert.strictEqual(posts.filter(p => p.violation_type === "URL_VIOLATION").length, 1, "URL violation deduped");
    console.log("PASS webcam-tab-closed violation; URL violation deduped");
  }

  // ---- 4. offline -> retry queue -> flushed by alarm; 4xx rejected not queued ----
  {
    let online = false; const posts = [];
    const fetchImpl = async (url, opts) => {
      if (!online) throw new TypeError("Failed to fetch");
      posts.push(JSON.parse(opts.body)); return { ok: true, status: 201, text: async () => "" };
    };
    const e = makeEnv({ fetchImpl });
    e.store.user = { email: "p@x.com", token: "T", refreshToken: "R" };
    e.store.activeSession = "ABC123"; e.store.violationCount = 0;
    await e.send({ type: "CONTEST_STARTED", data: { url: "https://contest.example/" } }, { id: "EXTID", url: "https://contest.example/" });
    await e.send({ type: "GAZE_VIOLATION", data: { reason: "offline" } });
    assert.strictEqual(e.store.pendingViolations.length, 1, "queued while offline");
    assert.strictEqual(e.store.violationCount, 1, "still counted toward kick while offline");
    online = true;
    e.listeners.alarm({ name: "flushPending" }); await sleep(50);
    assert.strictEqual(posts.length, 1); assert.strictEqual(e.store.pendingViolations.length, 0);
    console.log("PASS offline queue + alarm flush");
  }
  console.log("ALL BACKGROUND TESTS PASSED");
})().catch(e => { console.error("TEST FAILED:", e); process.exit(1); });