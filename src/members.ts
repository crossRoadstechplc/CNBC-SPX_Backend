// Superadmins and the people they manage. Who is a superadmin comes only from the server's settings, never from a request.
import express, { type Router } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import type { Config } from './config.ts';
import { parseCursor, requireId, toPage } from './content.ts';
import { isoTime, transaction, type Db } from './db.ts';
import { ApiError } from './errors.ts';
import { json, parse } from './http.ts';
import type { createLimits } from './limits.ts';
import type { Sessions } from './session.ts';

const PAGE_SIZE = 50;
const MAX_SEARCH = 200;

type Action = 'make_admin' | 'remove_admin' | 'make_superadmin' | 'remove_superadmin' | 'ban' | 'lift_ban' | 'delete';

/** Changes of rights and deletions of accounts happen one after another, so each sees what the one before it did. */
export const lockMembers = (client: PoolClient) => client.query("select pg_advisory_xact_lock(hashtext('cnbc-spx-delete-account'))");

const record = (client: PoolClient, actor: string | null, members: string[], action: Action) =>
  client.query('insert into member_changes (actor_id, member_id, action) select $1, unnest($2::uuid[]), $3', [actor, members, action]);

/**
 * Makes the superadmins exactly those of the settings; people who are no longer listed stay admins. With `userId`, only gives
 * that one person the role. Anybody can register any address with a password, so an address counts only when somebody
 * proved it is theirs, or when the account is an admin already. Returns how many addresses were not used.
 */
export async function applySuperAdmins(db: Db, emails: string[], userId?: string): Promise<number> {
  return transaction(db, async (client) => {
    await lockMembers(client);
    const { rows } = await client.query<{ id: string; is_superadmin: boolean }>(
      `select p.id, p.is_superadmin from profiles p join "user" u on u.id = p.id
       where lower(u.email) = any($1) and (u."emailVerified" or p.is_admin) and ($2::uuid is null or u.id = $2)`, [emails, userId ?? null]);
    const added = rows.filter((r) => !r.is_superadmin).map((r) => r.id);
    if (added.length) {
      // Nobody else could lift a superadmin's ban.
      await client.query('update profiles set is_admin = true, is_superadmin = true, is_banned = false where id = any($1)', [added]);
      await record(client, null, added, 'make_superadmin');
    }
    if (userId === undefined) {
      const { rows: removed } = await client.query<{ id: string }>(
        'update profiles set is_superadmin = false where is_superadmin and id <> all($1) returning id', [rows.map((r) => r.id)]);
      if (removed.length) await record(client, null, removed.map((r) => r.id), 'remove_superadmin');
    }
    return Math.max(0, emails.length - rows.length);
  });
}

/** At the start of the server, which must go on whatever happens here. Addresses are not logged. */
export async function startSuperAdmins(config: Pick<Config, 'superAdminEmails'>, db: Db) {
  const emails = config.superAdminEmails;
  if (!emails) return;
  try {
    const unused = await applySuperAdmins(db, emails);
    if (unused) {
      console.warn(`${unused} of ${emails.length} superadmin addresses not used: no account, or nobody proved that the address is theirs (logging in with Google does).`);
    }
  } catch (error) {
    console.error('The superadmins could not be set, so they are as before:', (error as Error).message);
  }
}

const MEMBER = `u.id, p.display_name as "displayName", u.email,
  case when p.is_superadmin then 'superadmin' when p.is_admin then 'admin' else 'member' end as role, p.is_banned as "isBanned",
  array(select distinct case a."providerId" when 'credential' then 'password' else a."providerId" end
        from account a where a."userId" = u.id and a."providerId" in ('credential', 'google') order by 1) as logins,
  (select count(*)::integer from comments c where c.author_id = u.id) as "commentCount", ${isoTime('u."createdAt"')} as "createdAt"`;
const FROM = 'from "user" u join profiles p on p.id = u.id';
const FILTERS = { all: 'true', admins: 'p.is_admin', banned: 'p.is_banned' };

interface Target { is_admin: boolean; is_superadmin: boolean; is_banned: boolean }

export function memberRoutes(db: Db, sessions: Sessions, limit: ReturnType<typeof createLimits>): Router {
  const router = express.Router();
  // Read from the database for every request, so a change of rights counts at once.
  router.use(async (req, res, next) => {
    await sessions.requireSuperAdmin(req, res);
    next();
  });
  const changing = limit('memberChange');
  const body = express.json({ limit: '1kb' });

  /** Call after lockMembers. The caller's own right is checked again, because it may have ended while this request waited. */
  async function requireTarget(client: PoolClient, actor: string, id: string): Promise<Target> {
    const { rows: [me] } = await client.query('select 1 from profiles where id = $1 and is_superadmin', [actor]);
    if (!me) throw new ApiError('forbidden', 'Only superadmins can do this.');
    if (id === actor) throw new ApiError('invalid', 'You cannot change your own account here.', 409);
    // Banning from the comments page does not take part in lockMembers, so the row is locked too.
    const { rows: [target] } = await client.query<Target>(
      'select is_admin, is_superadmin, is_banned from profiles where id = $1 for no key update', [id]);
    if (!target) throw new ApiError('not_found', 'This account no longer exists.');
    if (target.is_superadmin) throw new ApiError('invalid', 'Superadmins cannot be changed here.', 409);
    return target;
  }

  const query = z.object({
    search: z.string().trim().max(MAX_SEARCH, 'Please search for something shorter.').default(''),
    filter: z.enum(['all', 'admins', 'banned']).default('all'),
    cursor: z.unknown().optional(),
  });
  router.get('/', limit('members'), json(async (req) => {
    const { search, filter, cursor } = parse(query, req.query);
    const { rows } = await db.query(
      `select ${MEMBER} ${FROM}
       where ${FILTERS[filter]} and ($1::timestamptz is null or (u."createdAt", u.id) < ($1::timestamptz, $2::uuid))
         and ($3 = '' or p.display_name ilike '%' || $3 || '%' or u.email ilike '%' || $3 || '%')
       order by u."createdAt" desc, u.id desc limit ${PAGE_SIZE + 1}`,
      [...parseCursor(cursor), search.replace(/[\\%_]/g, '\\$&')]);
    return toPage(rows, 'createdAt', PAGE_SIZE);
  }));

  async function change(actor: string, value: unknown, column: 'is_admin' | 'is_banned', on: boolean, action: Action, check: (target: Target) => void) {
    const id = requireId(value).toLowerCase();
    return transaction(db, async (client) => {
      await lockMembers(client);
      const target = await requireTarget(client, actor, id);
      check(target);
      if (target[column] !== on) {
        await client.query(`update profiles set ${column} = $2 where id = $1`, [id, on]);
        await record(client, actor, [id], action);
      }
      return (await client.query(`select ${MEMBER} ${FROM} where u.id = $1`, [id])).rows[0];
    });
  }

  const adminBody = z.strictObject({ isAdmin: z.boolean() });
  router.put('/:id/admin', changing, body, json(async (req, res) => {
    const { isAdmin } = parse(adminBody, req.body);
    return change(res.locals.user.id, req.params.id, 'is_admin', isAdmin, isAdmin ? 'make_admin' : 'remove_admin', (target) => {
      if (isAdmin && target.is_banned) throw new ApiError('invalid', 'This person is banned. Lift the ban first.', 409);
    });
  }));

  const bannedBody = z.strictObject({ isBanned: z.boolean() });
  router.put('/:id/banned', changing, body, json(async (req, res) => {
    const { isBanned } = parse(bannedBody, req.body);
    return change(res.locals.user.id, req.params.id, 'is_banned', isBanned, isBanned ? 'ban' : 'lift_ban', (target) => {
      if (isBanned && target.is_admin) throw new ApiError('invalid', 'Admins cannot be banned. Take the admin role away first.', 409);
    });
  }));

  router.delete('/:id', changing, json(async (req, res) => {
    const id = requireId(req.params.id).toLowerCase();
    const actor: string = res.locals.user.id;
    await sessions.deleteAccount(id, async (client) => {
      const target = await requireTarget(client, actor, id);
      if (target.is_admin) throw new ApiError('invalid', 'Admins cannot be deleted. Take the admin role away first.', 409);
      await record(client, actor, [id], 'delete');
    });
  }));

  return router;
}
