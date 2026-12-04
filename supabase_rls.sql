-- CP Proctor — schema hardening + Row Level Security
-- ============================================================
-- Run this whole file in the Supabase SQL Editor. It is idempotent (safe to
-- re-run) and replaces the previous version.
--
-- Schema assumed (same as README):
--   sessions(code text primary key, admin_email text, created_at timestamptz default now())
--   session_members(id uuid pk default gen_random_uuid(), session_code text references sessions(code), user_email text, joined_at timestamptz default now())
--   violations(id uuid pk default gen_random_uuid(), session_code text references sessions(code), user_email text, violation_type text, details jsonb, created_at timestamptz default now())
--
-- What changed vs. the old file:
--   * `admins` allow-list: only listed emails can create sessions. The "role"
--     chosen at signup lives in user-editable metadata and is NOT trusted.
--   * Sessions are only visible to their organizer (the old "select using
--     (true)" let any signed-in user enumerate every session code = every
--     join secret).
--   * Violations can only be inserted by a MEMBER (or the organizer) of that session.
--   * Unique (session_code, user_email) on session_members -> idempotent join.
--   * CHECK constraints on violation_type and details size.
--   * Index for the dashboard's incremental polling query.
-- ============================================================

-- ---------- admins allow-list ----------
create table if not exists admins (email text primary key);
alter table admins enable row level security;

drop policy if exists "admins_select_self" on admins;
create policy "admins_select_self"
on admins for select
to authenticated
using (email = auth.jwt() ->> 'email');

-- No insert/update/delete policies: manage this table yourself in the SQL
-- Editor, e.g.:
--   insert into admins (email) values ('you@example.com');   -- use lowercase

-- ---------- constraints / indexes ----------
-- Remove duplicate memberships (keep one per session+user) before adding the constraint.
delete from session_members a
using session_members b
where a.session_code = b.session_code
  and a.user_email   = b.user_email
  and a.id > b.id;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'session_members_unique_member') then
    alter table session_members
      add constraint session_members_unique_member unique (session_code, user_email);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'violations_type_allowed') then
    -- NOT VALID: enforced for new rows without failing on any old test rows.
    alter table violations add constraint violations_type_allowed check (violation_type in (
      'LOCKDOWN_VIOLATION', 'URL_VIOLATION', 'FACE_NO_FACE_VIOLATION',
      'FACE_MULTIPLE_VIOLATION', 'GAZE_VIOLATION', 'CAMERA_LOST', 'WEBCAM_CLOSED'
    )) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'violations_details_small') then
    alter table violations add constraint violations_details_small
      check (details is null or pg_column_size(details) < 4096) not valid;
  end if;
end $$;

create index if not exists violations_session_created_idx
  on violations (session_code, created_at, id);

-- ---------- RLS on ----------
alter table sessions enable row level security;
alter table session_members enable row level security;
alter table violations enable row level security;

-- ---------- sessions ----------
drop policy if exists "sessions_select_authenticated" on sessions;
drop policy if exists "sessions_select_own" on sessions;
drop policy if exists "sessions_insert_own" on sessions;
drop policy if exists "sessions_insert_own_admin" on sessions;
drop policy if exists "sessions_update_own" on sessions;
drop policy if exists "sessions_delete_own" on sessions;

-- Participants never need to read `sessions`: joining validates the code via
-- the foreign key, which is checked by the database, not by RLS.
create policy "sessions_select_own"
on sessions for select
to authenticated
using (admin_email = auth.jwt() ->> 'email');

create policy "sessions_insert_own_admin"
on sessions for insert
to authenticated
with check (
  admin_email = auth.jwt() ->> 'email'
  and exists (select 1 from admins ad where ad.email = auth.jwt() ->> 'email')
);

create policy "sessions_update_own"
on sessions for update
to authenticated
using (admin_email = auth.jwt() ->> 'email')
with check (admin_email = auth.jwt() ->> 'email');

create policy "sessions_delete_own"
on sessions for delete
to authenticated
using (admin_email = auth.jwt() ->> 'email');

-- ---------- session_members ----------
drop policy if exists "session_members_insert_self" on session_members;
drop policy if exists "session_members_select_self_or_admin" on session_members;

create policy "session_members_insert_self"
on session_members for insert
to authenticated
with check (user_email = auth.jwt() ->> 'email');

create policy "session_members_select_self_or_admin"
on session_members for select
to authenticated
using (
  user_email = auth.jwt() ->> 'email'
  or exists (
    select 1 from sessions s
    where s.code = session_members.session_code
      and s.admin_email = auth.jwt() ->> 'email'
  )
);

-- ---------- violations ----------
drop policy if exists "violations_insert_self" on violations;
drop policy if exists "violations_insert_self_member" on violations;
drop policy if exists "violations_select_self_or_admin" on violations;

-- Insert only as yourself AND only into a session you belong to (or organize).
create policy "violations_insert_self_member"
on violations for insert
to authenticated
with check (
  user_email = auth.jwt() ->> 'email'
  and (
    exists (
      select 1 from session_members m
      where m.session_code = violations.session_code
        and m.user_email = auth.jwt() ->> 'email'
    )
    or exists (
      select 1 from sessions s
      where s.code = violations.session_code
        and s.admin_email = auth.jwt() ->> 'email'
    )
  )
);

create policy "violations_select_self_or_admin"
on violations for select
to authenticated
using (
  user_email = auth.jwt() ->> 'email'
  or exists (
    select 1 from sessions s
    where s.code = violations.session_code
      and s.admin_email = auth.jwt() ->> 'email'
  )
);

-- No update/delete policies on violations: records are immutable evidence.

-- ============================================================
-- Verify: run `node scripts/simulate_participants.js ...` (see TESTING.md).
-- It now includes negative tests (outsider insert, impersonation, cross-tenant
-- reads, update/delete attempts, bad violation_type) and exits non-zero on failure.
-- ============================================================