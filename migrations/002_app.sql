-- Content, engagement and moderation. The API passes the signed-in user's ID to these functions; they hold the
-- rules that must be exact under concurrency (counters, rate limits) and act as a second layer behind the API.

create schema private;

-- ---------------------------------------------------------------- tables

create table public.profiles (
  id uuid primary key references "user" ("id") on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 50),
  is_admin boolean not null default false,
  is_banned boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.content (
  id uuid primary key default gen_random_uuid(),
  title text not null check (title ~ '\S' and char_length(title) <= 200),
  caption text not null default '',
  synopsis text not null default '',
  transcript text not null default '',
  source text not null check (source in ('youtube', 'upload')),
  youtube_id text check (youtube_id ~ '^[A-Za-z0-9_-]{11}$'),
  -- Unique, so making or deleting one item never affects another item's video.
  video_path text unique check (video_path ~ '^[A-Za-z0-9][A-Za-z0-9._-]*$'),
  visibility text not null default 'private' check (visibility in ('public', 'private')),
  like_count integer not null default 0 check (like_count >= 0),
  share_count integer not null default 0 check (share_count >= 0),
  comment_count integer not null default 0 check (comment_count >= 0),
  created_at timestamptz not null default now(),
  published_at timestamptz,
  constraint content_one_video check (
    (source = 'youtube' and youtube_id is not null and video_path is null)
    or (source = 'upload' and video_path is not null and youtube_id is null)
  ),
  constraint content_public_complete check (
    visibility = 'private' or (synopsis ~ '\S' and transcript ~ '\S' and published_at is not null)
  )
);
create index content_public_order on public.content (published_at desc, id desc) where visibility = 'public';
create index content_admin_order on public.content (created_at desc, id desc);

create table public.likes (
  content_id uuid not null references public.content (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (content_id, user_id)
);
create index likes_user on public.likes (user_id);

create table public.comments (
  id uuid primary key default gen_random_uuid(),
  content_id uuid not null references public.content (id) on delete cascade,
  author_id uuid not null references public.profiles (id) on delete cascade,
  author_name text not null,
  body text not null check (body ~ '\S' and char_length(body) between 1 and 2000),
  hidden boolean not null default false,
  created_at timestamptz not null default now()
);
create index comments_order on public.comments (content_id, created_at desc, id desc);
create index comments_author on public.comments (author_id);

create table public.comment_reports (
  comment_id uuid not null references public.comments (id) on delete cascade,
  reporter_id uuid not null references public.profiles (id) on delete cascade,
  reason text not null check (reason ~ '\S' and char_length(reason) <= 500),
  created_at timestamptz not null default now(),
  dismissed_at timestamptz,
  primary key (comment_id, reporter_id)
);
create index comment_reports_reporter on public.comment_reports (reporter_id);

create table public.blocks (
  blocker_id uuid not null references public.profiles (id) on delete cascade,
  blocked_id uuid not null references public.profiles (id) on delete cascade,
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index blocks_blocked on public.blocks (blocked_id);

-- Matched as whole words or phrases, ignoring case. Letters, digits and spaces only.
create table public.blocked_words (
  word text primary key check (word ~ '^[[:alnum:]]+( [[:alnum:]]+)*$')
);
insert into public.blocked_words (word) values
  ('fuck'), ('fucking'), ('shit'), ('cunt'), ('nigger'), ('faggot'), ('kike'), ('retard'),
  ('seed phrase'), ('claim your airdrop'), ('connect your wallet'), ('guaranteed returns');

create table private.rate_limits (
  user_id uuid not null references public.profiles (id) on delete cascade,
  action text not null,
  window_start timestamptz not null,
  used integer not null,
  primary key (user_id, action)
);

-- ---------------------------------------------------------------- helpers

-- Raises an error whose message is safe to show. The API reads the code from `detail`.
create function private.fail(code text, message text) returns void
language plpgsql set search_path = '' as $$
begin
  raise exception using
    errcode = case code
      when 'unauthorized' then 'PT401' when 'forbidden' then 'PT403' when 'not_found' then 'PT404'
      when 'blocked' then 'PT403' when 'rate_limited' then 'PT429' else 'PT400' end,
    message = message,
    detail = code;
end $$;

create function private.is_admin(p_uid uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (select 1 from public.profiles where id = p_uid and is_admin)
$$;

create function private.require_user(p_uid uuid) returns uuid
language plpgsql stable set search_path = '' as $$
begin
  if p_uid is null or not exists (select 1 from public.profiles where id = p_uid) then
    perform private.fail('unauthorized', 'Please sign in and try again.');
  end if;
  return p_uid;
end $$;

create function private.require_admin(p_uid uuid) returns void
language plpgsql stable set search_path = '' as $$
begin
  if not private.is_admin(p_uid) then
    perform private.fail('forbidden', 'Only admins can do this.');
  end if;
end $$;

-- Counts one use in a fixed window. The row lock makes concurrent calls count correctly.
create function private.use_rate_limit(uid uuid, act text, max_uses integer, per interval) returns void
language plpgsql set search_path = '' as $$
declare total integer;
begin
  insert into private.rate_limits as r (user_id, action, window_start, used)
  values (uid, act, now(), 1)
  on conflict (user_id, action) do update set
    used = case when r.window_start <= now() - per then 1 else r.used + 1 end,
    window_start = case when r.window_start <= now() - per then now() else r.window_start end
  returning used into total;
  if total > max_uses then
    perform private.fail('rate_limited', 'You are doing that too often. Please wait a moment and try again.');
  end if;
end $$;

create function private.has_blocked_word(input text) returns boolean
language sql stable set search_path = '' as $$
  select exists (select 1 from public.blocked_words where input ~* ('\m' || word || '\M'))
$$;

create function private.trimmed(input text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(coalesce(input, ''), '^\s+|\s+$', '', 'g')
$$;

-- Returns the comment's author if the caller may see the comment.
create function private.visible_comment_author(target uuid) returns uuid
language plpgsql stable set search_path = '' as $$
declare author uuid;
begin
  select c.author_id into author
  from public.comments c join public.content k on k.id = c.content_id
  where c.id = target and not c.hidden and k.visibility = 'public';
  if author is null then perform private.fail('not_found', 'This comment is no longer available.'); end if;
  return author;
end $$;

-- ---------------------------------------------------------------- triggers

-- Flags live only in profiles, which no sign-up, sign-in or OAuth data can reach. The email address is never
-- used as a name, because names are shown in public.
create function private.create_profile() returns trigger
language plpgsql set search_path = '' as $$
declare
  chosen text := private.trimmed(left(private.trimmed(regexp_replace(new."name", '[[:cntrl:]]', '', 'g')), 50));
begin
  if chosen = '' or private.has_blocked_word(chosen) then chosen := 'Member'; end if;
  insert into public.profiles (id, display_name) values (new.id, chosen);
  return new;
end $$;
create trigger create_profile after insert on public."user"
  for each row execute function private.create_profile();

create function private.set_published_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.visibility = 'public' and new.published_at is null then new.published_at := now(); end if;
  return new;
end $$;
create trigger set_published_at before insert or update on public.content
  for each row execute function private.set_published_at();

create function private.count_like() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    update public.content set like_count = like_count + 1 where id = new.content_id;
  else
    update public.content set like_count = like_count - 1 where id = old.content_id;
  end if;
  return null;
end $$;
create trigger count_like after insert or delete on public.likes
  for each row execute function private.count_like();

-- comment_count covers comments that are not hidden.
create function private.count_comment() returns trigger
language plpgsql set search_path = '' as $$
declare
  delta integer := 0;
begin
  if tg_op <> 'INSERT' and not old.hidden then delta := delta - 1; end if;
  if tg_op <> 'DELETE' and not new.hidden then delta := delta + 1; end if;
  if delta <> 0 then
    update public.content set comment_count = comment_count + delta
    where id = case when tg_op = 'DELETE' then old.content_id else new.content_id end;
  end if;
  return null;
end $$;
create trigger count_comment after insert or delete or update of hidden on public.comments
  for each row execute function private.count_comment();

-- ---------------------------------------------------------------- functions for everyone

create function public.has_liked(p_uid uuid, p_content_id uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.likes l join public.content k on k.id = l.content_id
    where l.content_id = p_content_id and l.user_id = p_uid and k.visibility = 'public')
$$;

create function public.set_liked(p_uid uuid, p_content_id uuid, p_liked boolean)
returns table (liked boolean, like_count integer)
language plpgsql set search_path = '' as $$
#variable_conflict use_column
declare uid uuid := private.require_user(p_uid);
begin
  perform private.use_rate_limit(uid, 'like', 60, interval '1 minute');
  perform 1 from public.content where id = p_content_id and visibility = 'public' for no key update;
  if not found then perform private.fail('not_found', 'This video is no longer available.'); end if;
  if p_liked then
    insert into public.likes (content_id, user_id) values (p_content_id, uid) on conflict do nothing;
  else
    delete from public.likes where content_id = p_content_id and user_id = uid;
  end if;
  return query select coalesce(p_liked, false), k.like_count from public.content k where k.id = p_content_id;
end $$;

create function public.record_share(p_uid uuid, p_content_id uuid) returns integer
language plpgsql set search_path = '' as $$
declare total integer;
begin
  -- Sharing needs no account. Without one, the API limits it per network address instead.
  if p_uid is not null then
    perform private.use_rate_limit(private.require_user(p_uid), 'share', 10, interval '1 minute');
  end if;
  update public.content set share_count = share_count + 1
  where id = p_content_id and visibility = 'public' returning share_count into total;
  if not found then perform private.fail('not_found', 'This video is no longer available.'); end if;
  return total;
end $$;

create function public.list_comments(p_uid uuid, p_content_id uuid, p_before timestamptz default null, p_before_id uuid default null, p_limit integer default 20)
returns table (
  id uuid, content_id uuid, author_name text, is_mine boolean,
  body text, hidden boolean, created_at timestamptz)
language plpgsql stable set search_path = '' as $$
#variable_conflict use_column
declare uid uuid := p_uid;
begin
  if not exists (select 1 from public.content k where k.id = p_content_id and k.visibility = 'public') then
    perform private.fail('not_found', 'This video is no longer available.');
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

create function public.add_comment(p_uid uuid, p_content_id uuid, p_body text)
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
    perform private.fail('not_found', 'This video is no longer available.');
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

create function public.delete_own_comment(p_uid uuid, p_comment_id uuid) returns void
language plpgsql set search_path = '' as $$
declare uid uuid := private.require_user(p_uid);
begin
  delete from public.comments where id = p_comment_id and author_id = uid;
  if not found then perform private.fail('not_found', 'This comment is no longer available.'); end if;
end $$;

create function public.report_comment(p_uid uuid, p_comment_id uuid, p_reason text) returns void
language plpgsql set search_path = '' as $$
declare uid uuid := private.require_user(p_uid); why text := private.trimmed(p_reason);
begin
  if char_length(why) not between 1 and 500 then
    perform private.fail('invalid', 'Please give a reason of up to 500 characters.');
  end if;
  perform private.use_rate_limit(uid, 'report', 10, interval '1 minute');
  perform private.visible_comment_author(p_comment_id);
  insert into public.comment_reports (comment_id, reporter_id, reason) values (p_comment_id, uid, why)
  on conflict do nothing;
end $$;

create function public.block_comment_author(p_uid uuid, p_comment_id uuid) returns void
language plpgsql set search_path = '' as $$
declare uid uuid := private.require_user(p_uid); author uuid;
begin
  perform private.use_rate_limit(uid, 'block', 30, interval '1 minute');
  author := private.visible_comment_author(p_comment_id);
  if author = uid then perform private.fail('invalid', 'You cannot block yourself.'); end if;
  insert into public.blocks (blocker_id, blocked_id) values (uid, author) on conflict do nothing;
end $$;

-- ---------------------------------------------------------------- functions for admins

create function public.admin_list_reported(p_uid uuid, p_before timestamptz default null, p_before_id uuid default null, p_limit integer default 20)
returns table (
  id uuid, content_id uuid, author_name text, is_mine boolean, body text, hidden boolean,
  created_at timestamptz, content_title text, report_count integer, reasons text[])
language plpgsql stable set search_path = '' as $$
#variable_conflict use_column
begin
  perform private.require_admin(p_uid);
  return query
    select c.id, c.content_id, c.author_name, c.author_id = p_uid, c.body, c.hidden,
           c.created_at, k.title, r.total, r.reasons
    from public.comments c
    join public.content k on k.id = c.content_id
    cross join lateral (
      select count(*)::integer as total, array_agg(distinct x.reason) as reasons
      from public.comment_reports x where x.comment_id = c.id and x.dismissed_at is null
    ) r
    where r.total > 0 and (p_before is null or (c.created_at, c.id) < (p_before, p_before_id))
    order by c.created_at desc, c.id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 101);
end $$;

create function public.admin_set_comment_hidden(p_uid uuid, p_comment_id uuid, p_hidden boolean) returns void
language plpgsql set search_path = '' as $$
begin
  perform private.require_admin(p_uid);
  update public.comments set hidden = p_hidden where id = p_comment_id;
  if not found then perform private.fail('not_found', 'This comment no longer exists.'); end if;
end $$;

create function public.admin_dismiss_reports(p_uid uuid, p_comment_id uuid) returns void
language plpgsql set search_path = '' as $$
begin
  perform private.require_admin(p_uid);
  update public.comment_reports set dismissed_at = now() where comment_id = p_comment_id and dismissed_at is null;
end $$;

create function public.admin_ban_comment_author(p_uid uuid, p_comment_id uuid) returns void
language plpgsql set search_path = '' as $$
declare target public.profiles;
begin
  perform private.require_admin(p_uid);
  select p.* into target from public.comments c join public.profiles p on p.id = c.author_id where c.id = p_comment_id;
  if not found then perform private.fail('not_found', 'This comment no longer exists.'); end if;
  if target.is_admin then perform private.fail('invalid', 'Admins cannot be banned.'); end if;
  update public.profiles set is_banned = true where id = target.id;
end $$;
