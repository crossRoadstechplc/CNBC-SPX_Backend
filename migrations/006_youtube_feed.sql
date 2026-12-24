-- New videos from the YouTube channel that arrive by themselves (src/youtube-feed.ts).

-- The switch that admins turn on and off. One row, read by every running server.
create table public.youtube_feed (
  only_row boolean primary key default true check (only_row),
  enabled boolean not null default true
);
insert into public.youtube_feed default values;

-- Every YouTube video that was ever in `content`. It stays when the item is deleted, so a deleted video does not come back.
create table public.youtube_seen (
  youtube_id text primary key,
  seen_at timestamptz not null default now()
);

-- Also for videos that an admin adds by hand, and that may be gone again before the next check.
create function private.remember_youtube_video() returns trigger
language plpgsql set search_path = '' as $$
begin
  insert into public.youtube_seen (youtube_id) values (new.youtube_id) on conflict do nothing;
  return null;
end $$;
-- Before the copy below: from here on, nobody can add a video that both would miss.
create trigger remember_youtube_video after insert or update of youtube_id on public.content
  for each row when (new.youtube_id is not null) execute function private.remember_youtube_video();

insert into public.youtube_seen (youtube_id)
select distinct youtube_id from public.content where youtube_id is not null;
