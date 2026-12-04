# CP Proctor

A lightweight, browser-only proctoring system for competitive programming contests. No native agent, no OS-level hooks: everything runs inside a Chrome extension using in-browser ML (face-api.js / TensorFlow.js) and standard browser APIs (Fullscreen API, tab/URL events, webcam).

Works on any contest page: URL enforcement is scoped to the origin the contest was started from.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     Chrome Extension (MV3)                    │
│                                                                 │
│  content.js (every page; monitors ONLY during a contest)       │
│     fullscreen exits, paste, key-timing batches, start button  │
│                         │ messages                              │
│                         ▼                                       │
│                  background.js (service worker)                │
│                   - gates everything on contestActive          │
│                   - persisted violation counter + kick         │
│                   - serialized delivery, offline retry queue   │
│                   - tab/URL + webcam-tab-closed enforcement    │
│                         ▲                                       │
│  webcam.html/js ────────┘  face presence, multiple faces,       │
│  (face-api.js, on-device)  gaze/head-turn, lighting, camera     │
│                            lost; one detector pass per tick     │
│                                                                 │
│  supabase.js — shared config + authedFetch (token refresh)      │
│  popup / login / reset-password / dashboard                     │
└──────────────────────────┬──────────────────────────────────────┘
                            │ REST (PostgREST) + Auth
                            ▼
                    Supabase (Postgres + Auth + RLS)
            sessions / session_members / violations / admins
```

## Features

- **Fullscreen lockdown**: exiting fullscreen during a contest is a violation and blocks the page until re-entry. Fullscreen exits outside a contest (e.g. a video) are ignored.
- **URL enforcement**: leaving the contest origin is flagged (deduplicated across the tab-activated/updated events).
- **Face presence / multiple faces / head-turn detection**: on-device TinyFaceDetector + 68-point tiny landmarks, one detector pass per 1 s tick, with streak thresholds and per-type cooldowns.
- **Lighting-aware**: lighting is calibrated before the contest; poor lighting suppresses "no face" flags, but *sustained* unusable light (~15 s, e.g. a covered lens) is reported as an obscured camera.
- **Camera / monitor-tab integrity**: closing the webcam tab, unplugging the camera, or repeated detector failure is reported (`WEBCAM_CLOSED`, `CAMERA_LOST`) instead of silently disabling monitoring.
- **Sessions**: an organizer creates a session (random 6-char code); participants join with it (idempotently).
- **Reliable reporting**: token refresh on 401, an offline retry queue (retried every 30 s), and a violation counter that survives service-worker restarts. Kick state is re-derived from the server on join, so leaving and rejoining doesn't reset it.
- **Organizer dashboard**: incremental polling (only new rows), participant count from session *members*, high-risk count, and measured flag-delivery latency.
- **Privacy**: nothing is collected outside an active contest; key *values* are never captured (only counts and timing, batched).

## Install

1. Clone or download this repo.
2. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select the `extension/` folder.
3. Set up your own Supabase project (below).

### Supabase setup

1. Create a project at [supabase.com](https://supabase.com).
2. Create three tables:
   - `sessions(code text primary key, admin_email text, created_at timestamptz default now())`
   - `session_members(id uuid primary key default gen_random_uuid(), session_code text references sessions(code), user_email text, joined_at timestamptz default now())`
   - `violations(id uuid primary key default gen_random_uuid(), session_code text references sessions(code), user_email text, violation_type text, details jsonb, created_at timestamptz default now())`
3. Run **`supabase_rls.sql`** in the SQL Editor (idempotent). It creates the `admins` table, constraints, an index, and all RLS policies. Do this before sharing the extension: the anon key ships inside the extension source.
4. **Authorize organizers**: only emails in `admins` can create sessions (the "Admin" role picked at signup is user-editable and is *not* trusted):
   ```sql
   insert into admins (email) values ('you@example.com');  -- lowercase
   ```
5. In **Authentication > URL Configuration**, add `chrome-extension://<your-extension-id>/reset-password.html` to the Redirect URLs allow-list.
6. Put your project's `SUPABASE_URL` and `SUPABASE_ANON_KEY` in **`extension/supabase.js` only** (it is shared by every page and the service worker).

## Usage

**Participant:** sign in → enter the session code → Join → on the contest page click **Start Contest** → fix lighting until "Good" → **Begin Monitoring**. Keep the webcam tab open.

**Organizer:** sign in with an authorized account → Create Session → share the code → open `dashboard.html` and load the code.

## Known limitations

- **The extension is a sensor, not an authority.** A determined user can disable or modify their own browser extension; the kick screen is enforced client-side. The server only stores violations (and re-derives the kick count when someone rejoins). Real enforcement would need server-side review of the violation log.
- **Gaze detection is a head-pose proxy, not iris tracking**, with thresholds tuned on a small sample. No precision/recall has been measured.
- **Lighting calibration is an average-luminance check.**
- **Polling, not push.** The dashboard fetches only new rows each interval, but latency is still bounded by the poll interval. Supabase Realtime would remove that.
- **Paste detection is Chrome-only** and can't see OS-level clipboard use outside the browser.
- **Session codes are 6 random characters** (~1 billion combinations); joining is rate-limited by Supabase, not by this project.

## Performance

Measurements are built in; no numbers are written here in advance.

- **Detection loop cost**: the monitor screen shows `detect loop: Xms (avg, p95, max over N frames)`. Click **Export frame timings (CSV)** to dump the per-frame times (up to the last 3,600 frames) for your own p50/p95 analysis. Pair with Chrome Task Manager (`Shift+Esc`) for CPU%.
- **Flag delivery latency**: the dashboard card averages (poll time − `created_at`) over the last 50 violations discovered *after* the initial load (backfilled history is excluded). It's bounded by your poll interval and affected by clock skew between your machine and the database.
- **Backend concurrency**: `scripts/simulate_participants.js` prints write throughput and p50/p95/max latency.

## Testing

`npm install && npm test` runs 4 automated suites (jsdom + stubbed Chrome/Supabase APIs): token refresh, violation gating/counting/kick/retry queue, dashboard/popup rendering (incl. XSS payloads), webcam detection loop, and content-script behavior. See `TESTING.md` for backend and manual tests. `scripts/simulate_participants.js` runs concurrency checks plus negative security tests (outsider/impersonation inserts, cross-tenant reads, update/delete attempts, invalid types) and exits non-zero on failure.

## Roadmap / design decisions

- **Week 1–4:** extension scaffold, Supabase auth + sessions.
- **Week 4 pivot:** dropped the planned C++ local agent / OS-level enforcement for a browser-only design (lightweight, no native install, but can't see outside the browser).
- **Week 5–6:** fullscreen lockdown, organizer dashboard, in-browser face detection via face-api.js.
- **Hardening pass:** gaze detection, lighting calibration, origin-based URL check, RLS + admins allow-list, token refresh + retry queue, persisted counters, XSS fixes, incremental dashboard polling, webcam-integrity checks.

## License

Add your license of choice here.