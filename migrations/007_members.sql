-- Superadmins, who manage people (src/members.ts). The server sets them at its start from SUPERADMIN_EMAILS; no request can.

alter table public.profiles add column is_superadmin boolean not null default false;
alter table public.profiles add constraint profiles_superadmin_is_admin check (is_admin or not is_superadmin);

-- Order of the list of members.
create index user_newest on public."user" ("createdAt" desc, "id" desc);

-- Who changed whose rights. Ids only, and no references, so that a line outlives the accounts in it.
create table public.member_changes (
  id bigint generated always as identity primary key,
  -- Null: the server's settings, or a command on the owner's computer.
  actor_id uuid,
  member_id uuid not null,
  action text not null check (action in
    ('make_admin', 'remove_admin', 'make_superadmin', 'remove_superadmin', 'ban', 'lift_ban', 'delete')),
  created_at timestamptz not null default now()
);

-- As before, and now with a line in member_changes. The lock keeps somebody who becomes an admin at this moment from being banned.
create or replace function public.admin_ban_comment_author(p_uid uuid, p_comment_id uuid) returns void
language plpgsql set search_path = '' as $$
declare target public.profiles;
begin
  perform private.require_admin(p_uid);
  select p.* into target from public.comments c join public.profiles p on p.id = c.author_id where c.id = p_comment_id
  for no key update of p;
  if not found then perform private.fail('not_found', 'This comment no longer exists.'); end if;
  if target.is_admin then perform private.fail('invalid', 'Admins cannot be banned.'); end if;
  if target.is_banned then return; end if;
  update public.profiles set is_banned = true where id = target.id;
  insert into public.member_changes (actor_id, member_id, action) values (p_uid, target.id, 'ban');
end $$;
