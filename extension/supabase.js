// CP Proctor — shared Supabase client helpers.
// Loaded by every extension page via <script src="supabase.js"> and by the
// service worker via importScripts("supabase.js"). This is the ONLY place the
// project URL / anon key live (the anon key is public by design; Row Level
// Security in supabase_rls.sql is what protects the data).

const SUPABASE_URL = "https://hldwnmuptiidijgmuufb.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhsZHdubXVwdGlpZGlqZ211dWZiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE3NjEyMzYsImV4cCI6MjA5NzMzNzIzNn0.WuMr_ebkW950OaF8-k25BdlM1F4KRpFvxBMC9wwuC6o";

const KICK_THRESHOLD = 3;
const SESSION_CODE_RE = /^[A-Z0-9]{6,8}$/;
// 32 symbols (no 0/O/1/I) so `byte & 31` is bias-free.
const SESSION_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// Cryptographically random session code (Math.random is predictable).
function generateSessionCode(length = 6) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += SESSION_CODE_ALPHABET[b & 31];
  return out;
}

// Make a string safe to use as a CSS class token.
function safeClass(s) {
  return String(s == null ? "" : s).replace(/[^A-Za-z0-9_-]/g, "");
}

async function getStoredUser() {
  const { user } = await chrome.storage.local.get("user");
  return user || null;
}

// Single-flight refresh: Supabase refresh tokens rotate, so two concurrent
// refreshes with the same token can invalidate each other.
let refreshInFlight = null;

function refreshAccessToken() {
  if (refreshInFlight) return refreshInFlight;

  const p = (async () => {
    const user = await getStoredUser();
    if (!user || !user.refreshToken) return null;
    try {
      const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: { apikey: SUPABASE_ANON_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: user.refreshToken })
      });
      if (!res.ok) return null;
      const data = await res.json();

      // Re-read: the user may have signed out / switched while we were waiting.
      const latest = await getStoredUser();
      if (!latest || latest.email !== user.email) return null;

      await chrome.storage.local.set({
        user: { ...latest, token: data.access_token, refreshToken: data.refresh_token }
      });
      return data.access_token;
    } catch (err) {
      console.error("[CP Proctor] Token refresh network error:", err);
      return null;
    }
  })().finally(() => { refreshInFlight = null; });

  refreshInFlight = p;
  return p;
}

// fetch() against PostgREST with the signed-in user's JWT. On 401 (expired
// JWT) it refreshes the token once and retries. Rejects with
// Error("NOT_SIGNED_IN") if nobody is signed in; network errors propagate.
async function authedFetch(path, options = {}) {
  const url = /^https?:/.test(path) ? path : `${SUPABASE_URL}/rest/v1/${path}`;

  const attempt = (token) => fetch(url, {
    ...options,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      "Content-Type": "application/json",
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`
    }
  });

  const user = await getStoredUser();
  if (!user || !user.token) throw new Error("NOT_SIGNED_IN");

  let res = await attempt(user.token);
  if (res.status === 401) {
    const fresh = await refreshAccessToken();
    if (fresh) res = await attempt(fresh);
  }
  return res;
}