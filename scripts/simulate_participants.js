#!/usr/bin/env node
// Backend verification for CP Proctor: concurrent writes + negative security
// tests, run directly against the Supabase REST API (same endpoints the
// extension uses). Exits non-zero if any check fails.
//
// Usage:
//   node simulate_participants.js --url https://X.supabase.co --anon-key KEY \
//     --admin-email admin@test.com --admin-password '...' \
//     [--admin2-email other@test.com --admin2-password '...'] \
//     [--participants 5] [--violations-per-participant 2] [--session-code ABC123]
//
// Notes:
//   * --admin-email must be listed in the `admins` table (see supabase_rls.sql).
//   * --admin2-* (optional) enables the cross-tenant read test with a second organizer.
//   * Requires Node 18+. No dependencies.
//   * Does NOT exercise face detection / UI / fullscreen (see TESTING.md).

const crypto = require("crypto");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      args[key] = val;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const URL_BASE = args.url;
const ANON_KEY = args["anon-key"];
const ADMIN_EMAIL = args["admin-email"];
const ADMIN_PASSWORD = args["admin-password"];
const ADMIN2_EMAIL = args["admin2-email"];
const ADMIN2_PASSWORD = args["admin2-password"];
const N = parseInt(args.participants || "5", 10);
const PER = parseInt(args["violations-per-participant"] || "2", 10);
const PARTICIPANT_PASSWORD = args["participant-password"] || "TestPass123!";

if (!URL_BASE || !ANON_KEY || !ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error("Missing required args. See the header comment in this file.");
  process.exit(1);
}

const VIOLATION_TYPES = [
  "LOCKDOWN_VIOLATION", "URL_VIOLATION", "FACE_NO_FACE_VIOLATION",
  "FACE_MULTIPLE_VIOLATION", "GAZE_VIOLATION", "CAMERA_LOST", "WEBCAM_CLOSED"
];

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function generateCode() {
  return Array.from(crypto.randomBytes(6), (b) => ALPHABET[b & 31]).join("");
}

function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return 0;
  return sortedAsc[Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1))];
}

async function api(token, method, path, body, extraHeaders = {}) {
  const t0 = performance.now();
  const res = await fetch(`${URL_BASE}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...extraHeaders
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const ms = performance.now() - t0;
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* non-JSON body */ }
  return { ok: res.ok, status: res.status, json, text, ms };
}

async function signInOrUp(email, password, role) {
  const tokenReq = () => fetch(`${URL_BASE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  }).then((r) => r.json());

  let data = await tokenReq();
  if (!data.access_token) {
    await fetch(`${URL_BASE}/auth/v1/signup`, {
      method: "POST",
      headers: { apikey: ANON_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, data: { role } })
    });
    data = await tokenReq();
  }
  if (!data.access_token) throw new Error(`Could not authenticate ${email}: ${JSON.stringify(data)}`);
  return data.access_token;
}

async function fetchAllViolations(token, code) {
  const rows = [];
  for (let page = 0; page < 100; page++) {
    const r = await api(token, "GET",
      `violations?session_code=eq.${code}&select=*&order=created_at.asc,id.asc&limit=1000&offset=${page * 1000}`);
    if (!r.ok || !Array.isArray(r.json)) throw new Error(`read violations failed: ${r.status} ${r.text}`);
    rows.push(...r.json);
    if (r.json.length < 1000) break;
  }
  return rows;
}

const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass });
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const denied = (r) => r.status === 401 || r.status === 403;
// UPDATE/DELETE with no matching policy: PostgREST either denies or touches 0 rows.
const noRowsAffected = (r) => denied(r) || (r.ok && (r.json === null || (Array.isArray(r.json) && r.json.length === 0)));

async function inChunks(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

async function main() {
  console.log(`Signing in organizer ${ADMIN_EMAIL}...`);
  const adminToken = await signInOrUp(ADMIN_EMAIL, ADMIN_PASSWORD, "admin");

  let code = args["session-code"];
  if (!code) {
    for (let attempt = 0; attempt < 5 && !code; attempt++) {
      const c = generateCode();
      const r = await api(adminToken, "POST", "sessions", { code: c, admin_email: ADMIN_EMAIL }, { Prefer: "return=minimal" });
      if (r.ok) code = c;
      else if (r.status === 409) continue;
      else if (denied(r)) throw new Error(`Organizer ${ADMIN_EMAIL} can't create sessions (403). Add it to the admins table — see supabase_rls.sql.`);
      else throw new Error(`createSession failed: ${r.status} ${r.text}`);
    }
    if (!code) throw new Error("Could not create a session after 5 attempts.");
  }
  console.log(`Session code: ${code}`);

  console.log(`Signing in ${N} participants + 1 outsider${ADMIN2_EMAIL ? " + 2nd organizer" : ""}...`);
  const people = Array.from({ length: N }, (_, i) => ({ email: `sim-participant-${i + 1}@test.local` }));
  await inChunks(people, 5, async (p) => { p.token = await signInOrUp(p.email, PARTICIPANT_PASSWORD, "user"); });
  const outsider = { email: "sim-outsider@test.local" };
  outsider.token = await signInOrUp(outsider.email, PARTICIPANT_PASSWORD, "user");
  const admin2Token = ADMIN2_EMAIL ? await signInOrUp(ADMIN2_EMAIL, ADMIN2_PASSWORD, "admin") : null;

  const joinBody = (p) => ({ session_code: code, user_email: p.email });
  const joinPath = "session_members?on_conflict=session_code,user_email";
  const joinHdr = { Prefer: "resolution=ignore-duplicates,return=minimal" };

  console.log("\n== Concurrency ==");
  const joins = await Promise.all(people.map((p) => api(p.token, "POST", joinPath, joinBody(p), joinHdr)));
  check(`${N} concurrent joins succeed`, joins.every((r) => r.ok), `${joins.filter((r) => r.ok).length}/${N}`);

  const rejoins = await Promise.all(people.map((p) => api(p.token, "POST", joinPath, joinBody(p), joinHdr)));
  const members = await api(adminToken, "GET", `session_members?session_code=eq.${code}&select=user_email&limit=1000`);
  check("re-joining is idempotent (no duplicate members)",
    rejoins.every((r) => r.ok) && Array.isArray(members.json) && members.json.length === N,
    `members=${members.json && members.json.length}, expected ${N}`);

  const calls = [];
  for (const p of people) {
    for (let i = 0; i < PER; i++) {
      calls.push({ p, type: VIOLATION_TYPES[i % VIOLATION_TYPES.length] });
    }
  }
  const wallStart = performance.now();
  const writes = await Promise.all(calls.map(({ p, type }) => api(p.token, "POST", "violations", {
    session_code: code, user_email: p.email, violation_type: type,
    details: { reason: "simulated", sent_at: Date.now() }
  }, { Prefer: "return=minimal" })));
  const wallMs = performance.now() - wallStart;

  const lat = writes.map((w) => w.ms).sort((a, b) => a - b);
  console.log(`  writes=${writes.length}  wall=${wallMs.toFixed(0)}ms  ` +
    `throughput=${(writes.length / (wallMs / 1000)).toFixed(1)}/s  ` +
    `latency p50=${percentile(lat, 50).toFixed(0)}ms p95=${percentile(lat, 95).toFixed(0)}ms max=${lat[lat.length - 1].toFixed(0)}ms`);
  check("all concurrent violation writes succeed", writes.every((w) => w.ok), `${writes.filter((w) => w.ok).length}/${writes.length}`);

  console.log("\n== Security (negative tests) ==");
  const before = (await fetchAllViolations(adminToken, code)).length;

  const rOutsider = await api(outsider.token, "POST", "violations", {
    session_code: code, user_email: outsider.email, violation_type: "GAZE_VIOLATION", details: {}
  });
  check("non-member can't insert a violation into the session", denied(rOutsider), `status ${rOutsider.status}`);

  const rImpersonate = await api(people[0].token, "POST", "violations", {
    session_code: code, user_email: people[1 % N].email, violation_type: "GAZE_VIOLATION", details: {}
  });
  check("participant can't insert a violation as someone else", N < 2 || denied(rImpersonate), `status ${rImpersonate.status}`);

  const rBadType = await api(people[0].token, "POST", "violations", {
    session_code: code, user_email: people[0].email, violation_type: "NOT_A_REAL_TYPE", details: {}
  });
  check("invalid violation_type is rejected", !rBadType.ok && rBadType.status >= 400 && rBadType.status < 500, `status ${rBadType.status}`);

  const rBigDetails = await api(people[0].token, "POST", "violations", {
    session_code: code, user_email: people[0].email, violation_type: "GAZE_VIOLATION", details: { blob: "x".repeat(10000) }
  });
  check("oversized details payload is rejected", !rBigDetails.ok, `status ${rBigDetails.status}`);

  const rPatch = await api(people[0].token, "PATCH", `violations?session_code=eq.${code}`,
    { violation_type: "GAZE_VIOLATION" }, { Prefer: "return=representation" });
  check("participant can't UPDATE violations", noRowsAffected(rPatch), `status ${rPatch.status}`);

  const rDelete = await api(people[0].token, "DELETE", `violations?session_code=eq.${code}`, undefined, { Prefer: "return=representation" });
  check("participant can't DELETE violations", noRowsAffected(rDelete), `status ${rDelete.status}`);

  const rAdminDelete = await api(adminToken, "DELETE", `violations?session_code=eq.${code}`, undefined, { Prefer: "return=representation" });
  check("even the organizer can't DELETE violations (immutable evidence)", noRowsAffected(rAdminDelete), `status ${rAdminDelete.status}`);

  const ownView = await api(people[0].token, "GET", `violations?session_code=eq.${code}&select=user_email&limit=1000`);
  check("participant sees only their own violations",
    Array.isArray(ownView.json) && ownView.json.length > 0 && ownView.json.every((v) => v.user_email === people[0].email),
    `rows=${ownView.json && ownView.json.length}`);

  const outsiderView = await api(outsider.token, "GET", `violations?session_code=eq.${code}&select=id&limit=1000`);
  check("outsider reads zero violations", Array.isArray(outsiderView.json) && outsiderView.json.length === 0);

  const outsiderSessions = await api(outsider.token, "GET", `sessions?select=code&limit=1000`);
  check("non-organizer can't enumerate sessions", Array.isArray(outsiderSessions.json) && outsiderSessions.json.length === 0);

  const rNonAdminCreate = await api(outsider.token, "POST", "sessions", { code: generateCode(), admin_email: outsider.email });
  check("non-admin can't create a session", denied(rNonAdminCreate), `status ${rNonAdminCreate.status}`);

  if (admin2Token) {
    const v2 = await api(admin2Token, "GET", `violations?session_code=eq.${code}&select=id&limit=1000`);
    const s2 = await api(admin2Token, "GET", `sessions?code=eq.${code}&select=code`);
    check("a different organizer can't read this session's violations", Array.isArray(v2.json) && v2.json.length === 0);
    check("a different organizer can't see this session", Array.isArray(s2.json) && s2.json.length === 0);
  } else {
    console.log("  SKIP  cross-organizer tests (pass --admin2-email/--admin2-password to enable)");
  }

  console.log("\n== Final integrity ==");
  await new Promise((r) => setTimeout(r, 500));
  const stored = await fetchAllViolations(adminToken, code);
  const ids = new Set(stored.map((v) => v.id));
  const perUser = {};
  stored.forEach((v) => { perUser[v.user_email] = (perUser[v.user_email] || 0) + 1; });
  const expected = N * PER;

  check("organizer reads back exactly the expected number of violations", stored.length === expected, `${stored.length}/${expected}`);
  check("no duplicate violation IDs", ids.size === stored.length);
  check("per-user attribution is correct", people.every((p) => perUser[p.email] === PER));
  check("negative tests inserted/removed nothing", stored.length === before);

  const failed = results.filter((r) => !r.pass);
  console.log(`\n===== ${results.length - failed.length}/${results.length} checks passed =====`);
  if (failed.length) {
    console.log("FAILED:\n  - " + failed.map((f) => f.name).join("\n  - "));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Script failed:", err.message || err);
  process.exit(1);
});