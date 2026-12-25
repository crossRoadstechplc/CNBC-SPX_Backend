-- The newsroom (src/newsroom/): outlets whose stories are read, drafts made from them, and the list of everything that waits for a person.
-- Also what search engines need: sources, their own titles, and when a text last changed.

-- ---------------------------------------------------------------- content

alter table public.content
  add column updated_at timestamptz not null default now(),
  -- [{"name": text, "url": text or null}], checked by the API.
  add column sources jsonb not null default '[]' check (jsonb_typeof(sources) = 'array' and jsonb_array_length(sources) <= 10),
  add column seo_title text not null default '' check (char_length(seo_title) <= 70),
  add column seo_description text not null default '' check (char_length(seo_description) <= 170),
  add column awaiting_review boolean not null default false,
  add column awaiting_since timestamptz,
  add column reviewed_by uuid references public.profiles (id) on delete set null,
  add column reviewed_at timestamptz;

-- Nobody knows when old texts were changed last. The day they appeared is the honest guess.
update public.content set updated_at = greatest(created_at, published_at);

-- New videos that arrived by themselves and that no editor has completed yet.
update public.content set awaiting_review = true, awaiting_since = created_at
where kind = 'video' and source = 'youtube' and visibility = 'private' and transcript !~ '\S';

-- What waits is never public, whatever the program does.
alter table public.content add constraint content_awaiting_private check (not awaiting_review or visibility = 'private');
alter table public.content add constraint content_awaiting_since check (awaiting_review = (awaiting_since is not null));

create index content_awaiting on public.content (awaiting_since desc, id desc) where awaiting_review;
create index content_reviewed_by on public.content (reviewed_by) where reviewed_by is not null;

-- Likes, shares, comments and views change the row too, but not its text.
create function private.note_content_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.title, new.caption, new.synopsis, new.transcript, new.summary, new.key_points, new.body, new.image_url, new.image_alt,
      new.image_credit, new.sources, new.seo_title, new.seo_description)
    is distinct from
     (old.title, old.caption, old.synopsis, old.transcript, old.summary, old.key_points, old.body, old.image_url, old.image_alt,
      old.image_credit, old.sources, old.seo_title, old.seo_description) then
    new.updated_at := now();
  end if;
  -- A person made it public in the normal editor: then it waits no longer. Only for a row that was private and is changed.
  -- A new row that is public and waiting is refused by the constraint above.
  if old.awaiting_review and old.visibility = 'private' and new.visibility = 'public' then
    new.awaiting_review := false;
    new.reviewed_at := now();
  end if;
  if not new.awaiting_review then new.awaiting_since := null; end if;
  return new;
end $$;
create trigger note_content_change before update on public.content
  for each row execute function private.note_content_change();

-- ---------------------------------------------------------------- outlets and their stories

create table public.news_outlets (
  id uuid primary key default gen_random_uuid(),
  name text not null check (name ~ '\S' and char_length(name) <= 100),
  url text not null unique check (url ~ '^https://' and char_length(url) <= 1000),
  enabled boolean not null default true,
  -- How it is read. Null until it was read once.
  read_by text check (read_by in ('feed', 'page')),
  feed_url text check (feed_url ~ '^https://'),
  last_checked_at timestamptz,
  last_success_at timestamptz,
  problem text,
  created_at timestamptz not null default now()
);
-- Off until the outlet has agreed: the robots.txt of Addis Fortune, The Reporter and New Business Ethiopia blocks AI services by name, and Addis Standard refuses automatic readers.
insert into public.news_outlets (name, url, enabled) values
  ('Birr Metrics', 'https://birrmetrics.com/', true),
  ('Capital Ethiopia', 'https://capitalethiopia.com/', true),
  ('Fana', 'https://www.fanabc.com/english', true),
  ('Ethiopian News Agency', 'https://www.ena.et/web/eng', true),
  ('Shega', 'https://shega.co/rss', true),
  ('Ethiopian Business Review', 'https://ethiopianbusinessreview.net/', true),
  ('Addis Fortune', 'https://addisfortune.news/', false),
  ('The Reporter', 'https://www.thereporterethiopia.com/', false),
  ('New Business Ethiopia', 'https://newbusinessethiopia.com/', false),
  ('Addis Standard', 'https://addisstandard.com/', false);

-- Every story that was seen. The address stays for good, so that nothing is drafted twice. The text goes after 30 days.
create table public.news_items (
  id uuid primary key default gen_random_uuid(),
  url text not null unique check (url ~ '^https://' and char_length(url) <= 1000),
  outlet_id uuid references public.news_outlets (id) on delete set null,
  title text not null default '',
  text text not null default '',
  published_at timestamptz,
  seen_at timestamptz not null default now(),
  -- Was there without a date when its outlet was read for the first time. Only a date on its own page can show that it is new.
  maybe_old boolean not null default false,
  -- new: not judged yet. skipped: not chosen, or too thin. An admin's round by hand looks at skipped ones again.
  status text not null default 'new' check (status in ('new', 'skipped', 'drafted', 'rejected')),
  article_id uuid references public.content (id) on delete set null
);
create index news_items_outlet on public.news_items (outlet_id);
create index news_items_open on public.news_items (least(published_at, seen_at)) where status in ('new', 'skipped');
create index news_items_article on public.news_items (article_id) where article_id is not null;

-- What helps a person to judge a draft. Never part of a public answer.
create table public.draft_notes (
  article_id uuid primary key references public.content (id) on delete cascade,
  home_place text not null default 'none' check (home_place in ('top', 'five', 'none')),
  five_line text not null default '',
  place_reason text not null default '',
  facts jsonb not null default '[]' check (jsonb_typeof(facts) = 'array'),
  warnings jsonb not null default '[]' check (jsonb_typeof(warnings) = 'array'),
  created_at timestamptz not null default now()
);

-- The settings, and what the last round did. One row, shared by every running server.
create table public.newsroom (
  only_row boolean primary key default true check (only_row),
  enabled boolean not null default false,
  daily_limit integer not null default 5 check (daily_limit between 1 and 20),
  -- Goes up when drafting is switched off, which ends a round that is going on.
  stops integer not null default 0,
  -- How many drafts were made on that day in Addis Ababa. Rejected ones count too.
  drafted_on date,
  drafted integer not null default 0,
  -- The one round that is going on. It renews its time as it works, so one that died with its server frees the place.
  run_id uuid,
  running_until timestamptz,
  last_run_at timestamptz,
  last_success_at timestamptz,
  problem text,
  -- When the AI service said that it accepts requests again, after it refused one because a limit was reached.
  ai_ready_at timestamptz,
  -- Subjects besides business and Ethiopia, only for rounds that an admin starts.
  extra_topics text[] not null default '{}' check (cardinality(extra_topics) <= 10)
);
insert into public.newsroom default values;
