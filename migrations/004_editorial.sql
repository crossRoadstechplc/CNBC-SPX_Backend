-- Topics, articles, writers, word list, market figures and the homepage.
-- Articles are rows of `content`, so likes, shares, comments, reports and moderation work with their ids unchanged.
-- Everything about videos must therefore say kind = 'video'. Existing rows become videos through the default.

-- ---------------------------------------------------------------- topics

create table public.topics (
  slug text primary key check (slug ~ '^[a-z]+$'),
  name text not null check (name ~ '\S' and char_length(name) <= 60),
  intro text not null default '' check (char_length(intro) <= 300),
  visible boolean not null default true,
  position integer not null
);
insert into public.topics (slug, name, intro, position) values
  ('economics', 'Economics', 'Growth, prices, trade and jobs, and what they mean for everyday life.', 1),
  ('policy', 'Policy', 'The rules and decisions that shape how business is done.', 2),
  ('finance', 'Finance', 'Banks, savings, loans and insurance, and how money reaches people.', 3),
  ('markets', 'Markets', 'Shares, bonds, currencies and goods, and why their prices move.', 4),
  ('industries', 'Industries', 'Farms, factories, energy, transport and the people who build them.', 5),
  ('technology', 'Technology', 'Digital payments, connections and new tools changing how we work.', 6);

-- ---------------------------------------------------------------- writers, words, figures

create table public.writers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (name ~ '\S' and char_length(name) <= 100),
  role text not null default '' check (char_length(role) <= 100),
  bio text not null default '' check (char_length(bio) <= 1000),
  photo_url text check (photo_url ~ '^https://' and char_length(photo_url) <= 2000),
  is_sample boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.terms (
  id uuid primary key default gen_random_uuid(),
  term text not null check (term ~ '\S' and char_length(term) <= 100),
  meaning text not null check (meaning ~ '\S' and char_length(meaning) <= 1000),
  is_sample boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index terms_once on public.terms (lower(term));

create table public.figures (
  id uuid primary key default gen_random_uuid(),
  name text not null check (name ~ '\S' and char_length(name) <= 100),
  market_group text not null check (market_group in ('currency', 'shares', 'commodities', 'bonds')),
  unit text not null default '' check (char_length(unit) <= 30),
  decimals integer not null default 2 check (decimals between 0 and 6),
  source text not null check (source ~ '\S' and char_length(source) <= 100),
  position integer not null default 0,
  on_board boolean not null default false,
  visible boolean not null default true,
  is_sample boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.figure_values (
  id uuid primary key default gen_random_uuid(),
  figure_id uuid not null references public.figures (id) on delete cascade,
  as_of timestamptz not null,
  value double precision not null check (value between -1e15 and 1e15),
  -- One value per time. Its index also finds the newest value.
  constraint figure_values_once unique (figure_id, as_of)
);

create table public.topic_figures (
  topic text not null references public.topics (slug) on delete cascade,
  figure_id uuid not null references public.figures (id) on delete cascade,
  position integer not null check (position between 1 and 3),
  primary key (topic, figure_id),
  unique (topic, position)
);
create index topic_figures_figure on public.topic_figures (figure_id);

-- ---------------------------------------------------------------- articles

alter table public.content
  add column kind text not null default 'video' check (kind in ('video', 'news', 'opinion', 'explainer')),
  add column topic text references public.topics (slug),
  add column is_sample boolean not null default false,
  add column summary text not null default '' check (char_length(summary) <= 500),
  add column body text not null default '' check (char_length(body) <= 60000),
  add column key_points text[] not null default '{}' check (cardinality(key_points) <= 3),
  add column image_url text check (image_url ~ '^https://' and char_length(image_url) <= 2000),
  add column image_alt text not null default '' check (char_length(image_alt) <= 300),
  add column image_credit text not null default '' check (char_length(image_credit) <= 200),
  add column level text check (level in ('basics', 'first', 'further')),
  -- Order within a level. Without a number: after the others, oldest first.
  add column learn_position integer,
  add column writer_id uuid references public.writers (id) on delete set null,
  add column video_id uuid references public.content (id) on delete set null,
  add column reading_minutes integer not null generated always as
    (greatest(1, ceil(array_length(regexp_split_to_array(body, '\s+'), 1) / 200.0)::integer)) stored;

alter table public.content alter column source drop not null;
alter table public.content drop constraint content_one_video;
alter table public.content add constraint content_one_video check (
  case when kind = 'video' then
    source is not null and (
      (source = 'youtube' and youtube_id is not null and video_path is null)
      or (source = 'upload' and video_path is not null and youtube_id is null))
  else source is null and youtube_id is null and video_path is null end
);
alter table public.content drop constraint content_public_complete;
alter table public.content add constraint content_public_complete check (
  visibility = 'private' or (published_at is not null and
    case when kind = 'video' then synopsis ~ '\S' and transcript ~ '\S'
    else summary ~ '\S' and body ~ '\S'
      and (kind = 'opinion' or topic is not null)
      and (kind <> 'explainer' or level is not null) end)
);
alter table public.content add constraint content_level_explainer check (level is null or kind = 'explainer');
alter table public.content add constraint content_video_fields check (
  kind <> 'video' or (level is null and writer_id is null and video_id is null));

create index content_public_kind on public.content (kind, published_at desc, id desc) where visibility = 'public';
create index content_public_topic on public.content (topic, kind, published_at desc, id desc) where visibility = 'public';
create index content_admin_kind on public.content (kind, created_at desc, id desc);
create index content_writer on public.content (writer_id) where writer_id is not null;
create index content_linked_video on public.content (video_id) where video_id is not null;

create table public.article_terms (
  article_id uuid not null references public.content (id) on delete cascade,
  term_id uuid not null references public.terms (id) on delete cascade,
  position integer not null,
  primary key (article_id, term_id)
);
create index article_terms_term on public.article_terms (term_id);

create table public.article_figures (
  article_id uuid not null references public.content (id) on delete cascade,
  figure_id uuid not null references public.figures (id) on delete cascade,
  position integer not null,
  primary key (article_id, figure_id)
);
create index article_figures_figure on public.article_figures (figure_id);

-- ---------------------------------------------------------------- homepage

-- The settings are HomepageSettings in the app's types. Ids in them may point to items that were deleted or made
-- private since; the API leaves those out each time it reads them.
create table public.homepage (
  only_row boolean primary key default true check (only_row),
  draft jsonb not null,
  published jsonb not null,
  published_at timestamptz
);
insert into public.homepage (draft, published, published_at)
select s, s, now() from (select '{
  "stage": {"videoId": null, "headline": "", "summary": "", "startSeconds": 0, "endSeconds": null},
  "nextVideoIds": [], "five": [], "topStoryId": null,
  "blocks": [
    {"block": "stage", "visible": true}, {"block": "board", "visible": true}, {"block": "top", "visible": true},
    {"block": "topics", "visible": true}, {"block": "start", "visible": true}, {"block": "voices", "visible": true},
    {"block": "videos", "visible": true}]
}'::jsonb as s) as defaults;

-- ---------------------------------------------------------------- the same functions, without the word "video"

create or replace function public.set_liked(p_uid uuid, p_content_id uuid, p_liked boolean)
returns table (liked boolean, like_count integer)
language plpgsql set search_path = '' as $$
#variable_conflict use_column
declare uid uuid := private.require_user(p_uid);
begin
  perform private.use_rate_limit(uid, 'like', 60, interval '1 minute');
  perform 1 from public.content where id = p_content_id and visibility = 'public' for no key update;
  if not found then perform private.fail('not_found', 'This item is no longer available.'); end if;
  if p_liked then
    insert into public.likes (content_id, user_id) values (p_content_id, uid) on conflict do nothing;
  else
    delete from public.likes where content_id = p_content_id and user_id = uid;
  end if;
  return query select coalesce(p_liked, false), k.like_count from public.content k where k.id = p_content_id;
end $$;

create or replace function public.record_share(p_uid uuid, p_content_id uuid) returns integer
language plpgsql set search_path = '' as $$
declare total integer;
begin
  -- Sharing needs no account. Without one, the API limits it per network address instead.
  if p_uid is not null then
    perform private.use_rate_limit(private.require_user(p_uid), 'share', 10, interval '1 minute');
  end if;
  update public.content set share_count = share_count + 1
  where id = p_content_id and visibility = 'public' returning share_count into total;
  if not found then perform private.fail('not_found', 'This item is no longer available.'); end if;
  return total;
end $$;

create or replace function public.list_comments(p_uid uuid, p_content_id uuid, p_before timestamptz default null, p_before_id uuid default null, p_limit integer default 20)
returns table (
  id uuid, content_id uuid, author_name text, is_mine boolean,
  body text, hidden boolean, created_at timestamptz)
language plpgsql stable set search_path = '' as $$
#variable_conflict use_column
declare uid uuid := p_uid;
begin
  if not exists (select 1 from public.content k where k.id = p_content_id and k.visibility = 'public') then
    perform private.fail('not_found', 'This item is no longer available.');
  end if;
  return query
    select c.id, c.content_id, c.author_name, c.author_id is not distinct from uid,
           c.body, c.hidden, c.created_at
    from public.comments c
    where c.content_id = p_content_id and not c.hidden
      and (p_before is null or (c.created_at, c.id) < (p_before, p_before_id))
      and not exists (select 1 from public.blocks b where b.blocker_id = uid and b.blocked_id = c.author_id)
    order by c.created_at desc, c.id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 101);
end $$;

create or replace function public.add_comment(p_uid uuid, p_content_id uuid, p_body text)
returns table (
  id uuid, content_id uuid, author_name text, is_mine boolean,
  body text, hidden boolean, created_at timestamptz)
language plpgsql set search_path = '' as $$
#variable_conflict use_column
declare
  uid uuid := private.require_user(p_uid);
  text_in text := private.trimmed(p_body);
  me public.profiles;
begin
  select * into me from public.profiles p where p.id = uid;
  if me.is_banned then perform private.fail('blocked', 'You can no longer comment.'); end if;
  if char_length(text_in) not between 1 and 2000 then
    perform private.fail('invalid', 'Comments must be between 1 and 2000 characters.');
  end if;
  if not exists (select 1 from public.content k where k.id = p_content_id and k.visibility = 'public') then
    perform private.fail('not_found', 'This item is no longer available.');
  end if;
  if private.has_blocked_word(text_in) then
    perform private.fail('blocked', 'Your comment contains words that are not allowed here.');
  end if;
  perform private.use_rate_limit(uid, 'comment', 5, interval '1 minute');
  return query
    insert into public.comments as c (content_id, author_id, author_name, body)
    values (p_content_id, uid, me.display_name, text_in)
    returning c.id, c.content_id, c.author_name, true, c.body, c.hidden, c.created_at;
end $$;
