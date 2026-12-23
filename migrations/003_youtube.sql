-- The channel owner's approval to read captions, and the one-time links that ask for it.

create table youtube_connection (
  -- One row at most.
  only_row boolean primary key default true check (only_row),
  channel_id text not null,
  channel_title text not null,
  -- Encrypted by the API (src/youtube.ts). Never readable from the database alone.
  refresh_token text not null,
  status text not null default 'connected' check (status in ('connected', 'expired')),
  connected_at timestamptz not null default now()
);

create table youtube_invites (
  id uuid primary key default gen_random_uuid(),
  -- SHA-256 of the token in the link.
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);

-- One per visit to Google, tied to the browser that started it. Deleted when Google answers.
create table youtube_states (
  state_hash text primary key,
  challenge text not null,
  invite_id uuid not null references youtube_invites (id) on delete cascade,
  expires_at timestamptz not null
);
