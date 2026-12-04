# Testing

## 0. Unit/logic tests (no browser or Supabase needed)

```bash
npm install && npm test
```

Covers: single-flight token refresh + retry on 401; violation gating (nothing counts outside a contest), spoofed-message rejection, persisted counter, kick at 3 and no restart; webcam-tab-closed and URL-violation dedupe; offline retry queue; dashboard incremental polling, dedupe, new-row highlight, latency sampling; XSS payloads rendered inert in dashboard and popup; detection loop (one detector pass per tick, streak/cooldown, obscured-camera path, survives errors, `CAMERA_LOST`); content-script gating and privacy (key values never sent). These run against stubbed browser/Supabase APIs — they do **not** replace the manual checklist below.

## 1. Automated backend check (RLS + concurrency)

Requires `supabase_rls.sql` to be applied and your organizer email to be in the `admins` table.

```bash
node scripts/simulate_participants.js \
  --url https://YOUR_PROJECT.supabase.co \
  --anon-key YOUR_ANON_KEY \
  --admin-email admin@test.com --admin-password '...' \
  --admin2-email other-admin@test.com --admin2-password '...' \
  --participants 5 --violations-per-participant 2
```

(`--admin2-*` is optional; it enables the cross-organizer tests. Add that second email to `admins` too if you want it to be a realistic organizer.)

It checks: concurrent joins, idempotent re-join, concurrent violation writes (count, unique IDs, attribution), and negative tests — non-member insert, impersonation, invalid type, oversized payload, participant/organizer UPDATE/DELETE, participant sees only own rows, outsider and other-organizer read nothing, non-admin can't create sessions. It prints write throughput and p50/p95/max latency and exits non-zero on any failure.

Scale it to get meaningful numbers, e.g. `--participants 50 --violations-per-participant 20`, and record the output.

It does **not** exercise face detection, fullscreen, or UI — use the manual checklist.

## 2. Manual multi-user checklist (~20 min)

Use separate Chrome **profiles** (not tabs): `chrome.storage.local` is per-profile.

1. **Setup:** Profile A = organizer (email in `admins`); Profiles B–F = participants. Load the unpacked extension in each.
2. **Join:** A creates a session; B–F join within a few seconds. Expect 5 successes, no errors.
3. **Simultaneous violations:** B–F start the contest and, within ~10 s, all exit fullscreen and all navigate away. Expect 10 violations on A's dashboard, correctly attributed, and a Participants card of 5.
4. **Dashboard correctness:** while B–F trigger webcam violations, watch A's dashboard: participants = 5, total grows monotonically, new rows highlight, high-risk count updates at 3+.
5. **Kick:** push p3 past 3 violations. Expect p3's tab to show the removed screen; others unaffected. Then have p3 **leave and rejoin**: the Start button must stay hidden (kick state is re-derived from the server).
6. **Fixed-bug regressions:**
   - Exit fullscreen of a YouTube video while *in a session but not in a contest* → no violation.
   - Close the webcam monitor tab mid-contest → `WEBCAM_CLOSED` appears on the dashboard.
   - Cover the camera lens for ~20 s → a `FACE_NO_FACE_VIOLATION` with "Camera obscured".
   - Unplug the camera → `CAMERA_LOST`.
   - Go offline, trigger a violation, go online → it appears within ~30 s (retry queue).
   - Page title `<img src=x onerror=alert(1)>` on a visited tab → no script runs in the popup event log or dashboard.
7. **Record** screenshots/timestamps/console errors — that's your real evidence.