// The addresses for prices: two for everybody, and the admin ones, which are mounted inside the admin routes after the check that the
// caller is an admin.
import express, { type Router } from 'express';
import { z } from 'zod';

import { ids, needed, text, webAddress } from '../article-input.ts';
import { isId, requireId } from '../content.ts';
import { transaction, type Db } from '../db.ts';
import { ApiError } from '../errors.ts';
import { json, parse } from '../http.ts';
import type { createLimits } from '../limits.ts';
import { checkAddress, Problem } from '../newsroom/web.ts';
import { currencyProblem } from './find.ts';
import { daysBetween, today } from './page.ts';
import type { Prices } from './prices.ts';
import { IS_HOME, KINDS, ON_HOME, readHistory, readMarkets } from './shown.ts';

const kind = z.enum(KINDS);
const DECIMALS = 'The number of decimals must be a whole number from 0 to 6.';
const sourceInput = z.strictObject({
  kind, name: needed(100, 'The name'), url: text(1000, 'The address'), enabled: z.boolean(),
  // Left out by websites from before the banks on the homepage.
  onHome: z.boolean().optional(), shortName: text(40, 'The short name').optional(),
}).refine((s) => !s.onHome || s.kind === 'currency', { error: 'Only outlets of currencies can be chosen for the homepage.' });
const itemInput = z.strictObject({
  kind, name: needed(100, 'The name'),
  code: text(12, 'The code').transform((c) => c.toUpperCase()).refine((c) => /^([A-Z0-9][A-Z0-9.\-]*)?$/.test(c), { error: 'The code can only have letters, digits, points and hyphens.' }),
  unit: text(30, 'The unit'), decimals: z.int({ error: DECIMALS }).min(0, { error: DECIMALS }).max(6, { error: DECIMALS }), onHome: z.boolean(), visible: z.boolean(),
});
const PRICE = 'The price must be a number above zero.';
const amount = z.number({ error: PRICE }).positive({ error: PRICE }).lt(1e12, { error: PRICE });
const WHEN = 'Please give the day of the price.';
const typedInput = z.strictObject({
  value: amount, selling: amount.nullish(), sourceName: text(100, 'The source').optional(),
  sourceId: z.string().refine(isId, { error: 'Please choose the bank from the list.' }).optional(), sourceUrl: webAddress('The address of the source').optional(),
  asOf: z.union([z.iso.datetime({ offset: true }), z.iso.date()], { error: WHEN }).transform((v) => new Date(v))
    .refine((d) => d.getTime() > Date.UTC(1990, 0, 1), { error: WHEN }).refine((d) => daysBetween(today(d.getTime()), today()) >= 0, { error: 'That day has not come yet.' }),
}).refine((t) => t.sourceId || t.sourceName, { error: 'The source is missing.' });
const newItemInput = itemInput.extend({ price: typedInput.optional() });
const homeInput = z.strictObject({ itemIds: ids(1000, 'The list is too long.') });
const FULL = `At most ${ON_HOME} currencies of a bank can be on the homepage. Please take another one off first.`;
const orderInput = z.strictObject({ kind, ids: ids(1000, 'The list is too long.') });
const heldInput = z.strictObject({ ids: ids(1000, 'The list is too long.').refine((list) => list.length > 0, { error: 'Please choose a price.' }) });

export function priceRoutes(db: Db): Router {
  const router = express.Router();
  router.get('/prices', json(async () => readMarkets(db, false)));
  router.get('/prices/:id/history', json(async (req) => {
    const history = await readHistory(db, requireId(req.params.id));
    if (!history) throw new ApiError('not_found', 'This price is no longer available.');
    return history;
  }));
  return router;
}

export function priceAdminRoutes(db: Db, prices: Prices, limit: ReturnType<typeof createLimits>): Router {
  const router = express.Router();
  const body = express.json({ limit: '50kb' });
  const idOf = (value: unknown, what: string) => {
    if (!isId(value)) throw new ApiError('not_found', `This ${what} no longer exists.`);
    return value;
  };
  /** Null for a bank whose prices are only typed. */
  const addressOf = ({ kind: k, url }: { kind: string; url: string }) => {
    if (!url && k === 'currency') return null;
    try {
      return checkAddress(url).href;
    } catch (error) {
      if (error instanceof Problem) throw new ApiError('invalid', error.message);
      throw error;
    }
  };

  router.get('/prices', json(async () => prices.getAdmin()));
  router.put('/prices', body, json(async (req) => prices.set(parse(z.strictObject({ automatic: z.boolean() }), req.body).automatic)));
  router.post('/prices/run', limit('pricesRun'), body, json(async (req) => prices.runNow(parse(z.strictObject({ kind: kind.optional() }), req.body ?? {}).kind)));

  /**
   * Whatever changes which currencies a bank shows on the homepage, or makes a bank from a name, goes one at a time. So no bank gets a sixth one, and two
   * admins who type the same new bank get one. Always the first lock of a transaction, so that no two wait for each other.
   */
  const lockChoices = (client: Pick<Db, 'query'>) => client.query(`select pg_advisory_xact_lock(hashtext('cnbc-spx-price-home'))`);

  /** All ids of the kind have to be there, so that two people who sort at the same time notice it. */
  const order = (table: 'price_sources' | 'price_items') => json(async (req) => {
    const input = parse(orderInput, req.body);
    await transaction(db, async (client) => {
      const { rows } = await client.query<{ id: string }>(`select id from ${table} where kind = $1 order by id for update`, [input.kind]);
      if (rows.length !== input.ids.length || rows.some((r) => !input.ids.includes(r.id))) throw new ApiError('invalid', 'The list has changed. Please load it again.');
      await client.query(`update ${table} t set position = x.n from unnest($1::uuid[]) with ordinality as x (id, n) where t.id = x.id`, [input.ids]);
    });
  });
  const remove = (table: 'price_sources' | 'price_items', what: string) => json(async (req) => {
    const id = idOf(req.params.id, what);
    await transaction(db, async (client) => {
      await lockChoices(client);
      // For the case that this is the last bank: the next one starts with what was chosen until now.
      if (table === 'price_sources') await client.query(`update price_items i set on_home = ${IS_HOME} where kind = 'currency' and on_home <> ${IS_HOME}`);
      const { rowCount } = await client.query(`delete from ${table} where id = $1`, [id]);
      if (!rowCount) throw new ApiError('not_found', `This ${what} no longer exists.`);
    });
  });

  router.put('/prices/sources/order', body, order('price_sources'));
  router.post('/prices/sources', limit('outletSave'), body, json(async (req) => {
    const s = parse(sourceInput, req.body);
    const url = addressOf(s);
    await transaction(db, async (client) => {
      await lockChoices(client);
      const { rows: [made] } = await client.query<{ id: string }>(
        `insert into price_sources (kind, name, url, enabled, on_home, short_name, position) select $1, $2, $3, $4, $5, $6, coalesce(max(position), 0) + 1 from price_sources where kind = $1 returning id`,
        [s.kind, s.name, url, s.enabled, s.onHome ?? false, s.shortName ?? '']);
      // A new bank starts with the currencies of the first one. The very first one with those that were chosen without a bank.
      if (s.kind === 'currency') {
        await client.query(
          `with first as (select id from price_sources where kind = 'currency' and id <> $1 order by position, name, id limit 1)
           insert into price_home (source_id, item_id) select $1, i.id from price_items i
           where i.kind = 'currency' and case when exists (select 1 from first) then exists (select 1 from price_home where item_id = i.id and source_id = (select id from first)) else i.on_home end
           order by i.position, i.name, i.id limit ${ON_HOME}`, [made!.id]);
      }
    });
  }));
  /** The whole choice of one bank. */
  router.put('/prices/sources/:id/home', body, json(async (req) => {
    const id = idOf(req.params.id, 'outlet');
    const { itemIds } = parse(homeInput, req.body);
    await transaction(db, async (client) => {
      await lockChoices(client);
      const { rows: [source] } = await client.query<{ kind: string }>('select kind from price_sources where id = $1', [id]);
      if (!source) throw new ApiError('not_found', 'This outlet no longer exists.');
      if (source.kind !== 'currency') throw new ApiError('invalid', 'Only outlets of currencies have their own choice for the homepage.');
      if (itemIds.length > ON_HOME) throw new ApiError('invalid', FULL);
      const { rowCount } = await client.query(`select 1 from price_items where id = any($1::uuid[]) and kind = 'currency'`, [itemIds]);
      if (rowCount !== itemIds.length) throw new ApiError('invalid', 'One of these is no currency in the list. Please load the page again.');
      await client.query('delete from price_home where source_id = $1 and item_id <> all($2::uuid[])', [id, itemIds]);
      await client.query('insert into price_home (source_id, item_id) select $1, unnest($2::uuid[]) on conflict do nothing', [id, itemIds]);
    });
  }));
  router.put('/prices/sources/:id', limit('outletSave'), body, json(async (req) => {
    const id = idOf(req.params.id, 'outlet');
    const s = parse(sourceInput, req.body);
    const url = addressOf(s);
    await transaction(db, async (client) => {
      const { rows: [old] } = await client.query<{ kind: string; url: string | null }>('select kind, url from price_sources where id = $1 for update', [id]);
      if (!old) throw new ApiError('not_found', 'This outlet no longer exists.');
      if (old.kind !== s.kind) throw new ApiError('invalid', 'The kind of an outlet cannot be changed.');
      await client.query('update price_sources set name = $2, url = $3, enabled = $4, on_home = coalesce($5, on_home), short_name = coalesce($6, short_name) where id = $1',
        [id, s.name, url, s.enabled, s.onHome ?? null, s.shortName ?? null]);
      if (old.url === url) return;
      // Another page is another outlet in all but name: what waited came from the old one, and a person looks at the first new prices.
      await client.query('update price_sources set page_since = clock_timestamp(), last_checked_at = null, last_success_at = null, problem = null where id = $1', [id]);
      await client.query(`delete from price_values where source_id = $1 and status <> 'live'`, [id]);
    });
  }));
  // What it said goes with it.
  router.delete('/prices/sources/:id', remove('price_sources', 'outlet'));

  /** Shows a currency on the homepage at one bank, or at all of them, wherever there is room. Returns whether it is there now. */
  const addHome = async (client: Pick<Db, 'query'>, item: string, bank: string | null) => {
    await client.query(
      `insert into price_home (source_id, item_id) select s.id, $1 from price_sources s
       where s.kind = 'currency' and ($2::uuid is null or s.id = $2) and (select count(*) from price_home where source_id = s.id) < ${ON_HOME} on conflict do nothing`, [item, bank]);
    const { rows: [now] } = await client.query<{ there: boolean }>(
      'select exists (select 1 from price_home where item_id = $1 and ($2::uuid is null or source_id = $2)) as there', [item, bank]);
    return now!.there;
  };
  const checkHome = async (client: Pick<Db, 'query'>, itemKind: string, id: string | null) => {
    const { rows: [row] } = await client.query<{ n: number }>(
      'select count(*)::int as n from price_items where kind = $1 and on_home and id is distinct from $2::uuid', [itemKind, id]);
    if (row!.n >= ON_HOME) throw new ApiError('invalid', `At most ${ON_HOME} of a kind can be on the homepage. Please take another one off first.`);
  };
  /** The one choice of an item, for all banks or only for this one. Only for a value that is new. */
  const setHome = async (client: Pick<Db, 'query'>, id: string, itemKind: string, on: boolean, bank: string | null) => {
    const { rowCount: banks } = itemKind === 'currency' ? await client.query(`select 1 from price_sources where kind = 'currency' limit 1`) : { rowCount: 0 };
    if (banks) {
      if (!on) await client.query('delete from price_home where item_id = $1', [id]);
      else if (!(await addHome(client, id, bank))) throw new ApiError('invalid', FULL);
      return;
    }
    if (on) await checkHome(client, itemKind, id);
    await client.query('update price_items set on_home = $2 where id = $1', [id, on]);
  };
  router.put('/prices/items/order', body, order('price_items'));
  /** Two items for one thing would share its prices between them. Names count without their spaces, except when both have a code of their own. */
  const checkNew = async (client: Pick<Db, 'query'>, i: z.output<typeof itemInput>) => {
    const { rows: [same] } = await client.query<{ name: string }>(
      `select name from price_items where kind = $1 and ($2 <> '' and upper(code) = $2 or lower(name) = lower($3)
         or ($2 = '' or code = '') and regexp_replace(lower(name), '\\s', '', 'g') = regexp_replace(lower($3), '\\s', '', 'g')) limit 1`, [i.kind, i.code, i.name]);
    if (same) throw new ApiError('invalid', `"${same.name}" is already in the list. You can type a price there.`);
  };
  /** The bank that a typed price of a currency belongs to: the chosen one, the one with that name, or a new one without a page. */
  const bankOf = async (client: Pick<Db, 'query'>, { sourceId, sourceName }: z.output<typeof typedInput>) => {
    if (sourceId) {
      const { rows: [bank] } = await client.query<{ id: string }>(`select id from price_sources where id = $1 and kind = 'currency' for key share`, [sourceId]);
      if (!bank) throw new ApiError('invalid', 'This bank is no longer in the list. Please choose another one.');
      return bank.id;
    }
    const { rows: [known] } = await client.query<{ id: string }>(
      `select id from price_sources where kind = 'currency' and lower($1) in (lower(btrim(name)), lower(btrim(short_name)))
       order by lower(btrim(name)) = lower($1) desc, enabled desc, position, id limit 1 for key share`, [sourceName]);
    if (known) return known.id;
    const { rows: [made] } = await client.query<{ id: string }>(
      `insert into price_sources (kind, name, on_home, position) select 'currency', $1, true, coalesce(max(position), 0) + 1 from price_sources where kind = 'currency' returning id`, [sourceName]);
    return made!.id;
  };
  /**
   * A price by hand is live at once, and takes the place of the one that its bank, or for other kinds an admin, gave for the same day.
   * Returns the bank, and whether it is the first price of this currency there.
   */
  const saveTyped = async (client: Pick<Db, 'query'>, id: string, itemKind: string, input: z.output<typeof typedInput>) => {
    const selling = input.selling ?? null;
    if (itemKind !== 'currency' && selling !== null) throw new ApiError('invalid', 'Only currencies have a selling price.');
    const problem = itemKind === 'currency' ? currencyProblem(input.value, selling) : null;
    if (problem) throw new ApiError('invalid', `Please check the numbers: ${problem}.`);
    if (itemKind !== 'currency' && input.sourceId) throw new ApiError('invalid', 'Only the price of a currency belongs to a bank.');
    const bank = itemKind === 'currency' ? await bankOf(client, input) : null;
    const day = today(input.asOf.getTime());
    const { rowCount: known } = bank ? await client.query(`select 1 from price_values where item_id = $1 and origin = $2 and status = 'live' limit 1`, [id, bank]) : { rowCount: 0 };
    // What waits for that day or an older one is answered by it.
    if (bank) await client.query(`delete from price_values where item_id = $1 and origin = $2 and status = 'held' and day <= $3`, [id, bank, day]);
    await client.query(
      `insert into price_values (item_id, source_id, by_hand, typed_name, typed_url, value, selling, day, as_of, status) values ($1, $8, true, $2, $3, $4, $5, $6, $7, 'live')
       on conflict (item_id, origin, day) where status = 'live' do update set typed_name = excluded.typed_name, typed_url = excluded.typed_url,
         read_at = case when price_values.by_hand then price_values.read_at else price_values.saved_at end, by_hand = true, reason = null, previous = null,
         value = excluded.value, selling = excluded.selling, as_of = excluded.as_of, saved_at = now()`,
      [id, bank ? null : input.sourceName, input.sourceUrl ?? null, input.value, selling, day, input.asOf, bank]);
    return { bank, first: !known };
  };
  router.post('/prices/items', body, json(async (req) => {
    const { price, ...i } = parse(newItemInput, req.body);
    // Both or neither: a wrong price leaves no item behind.
    return transaction(db, async (client) => {
      await lockChoices(client);
      await checkNew(client, i);
      const { rows: [item] } = await client.query<{ id: string }>(
        `insert into price_items (kind, name, code, unit, decimals, visible, position)
         select $1, $2, $3, $4, $5, $6, coalesce(max(position), 0) + 1 from price_items where kind = $1 returning id`,
        [i.kind, i.name, i.code, i.unit, i.decimals, i.visible]);
      const { bank } = price ? await saveTyped(client, item!.id, i.kind, price) : { bank: null };
      if (i.onHome) await setHome(client, item!.id, i.kind, true, bank);
      return { id: item!.id };
    });
  }));
  router.put('/prices/items/:id', body, json(async (req) => {
    const id = idOf(req.params.id, 'item');
    const i = parse(itemInput, req.body);
    await transaction(db, async (client) => {
      await lockChoices(client);
      const { rows: [old] } = await client.query<{ kind: string; code: string; unit: string; on_home: boolean }>(
        `select kind, code, unit, ${IS_HOME} as on_home from price_items i where id = $1 for update`, [id]);
      if (!old) throw new ApiError('not_found', 'This item no longer exists.');
      if (old.kind !== i.kind) throw new ApiError('invalid', 'The kind of an item cannot be changed.');
      // Banks have their own choices. So for a currency this does something only when it was changed here.
      if (i.onHome !== old.on_home) await setHome(client, id, i.kind, i.onHome, null);
      await client.query('update price_items set name = $2, code = $3, unit = $4, decimals = $5, visible = $6 where id = $1',
        [id, i.name, i.code, i.unit, i.decimals, i.visible]);
      if (old.code === i.code && old.unit === i.unit) return;
      await client.query('update price_items set meaning_since = clock_timestamp(), problem = null where id = $1', [id]);
      await client.query(`delete from price_values where item_id = $1 and status <> 'live'`, [id]);
    });
  }));
  router.delete('/prices/items/:id', remove('price_items', 'item'));

  router.post('/prices/items/:id/value', body, json(async (req) => {
    const id = idOf(req.params.id, 'item');
    const input = parse(typedInput, req.body);
    await transaction(db, async (client) => {
      await lockChoices(client);
      const { rows: [item] } = await client.query<{ kind: string }>('select kind from price_items where id = $1 for update', [id]);
      if (!item) throw new ApiError('not_found', 'This item no longer exists.');
      const { bank, first } = await saveTyped(client, id, item.kind, input);
      // A bank without a page shows what is typed for it. Only the first time, so that a currency that was taken off stays off.
      const { rowCount: noPage } = bank && first ? await client.query('select 1 from price_sources where id = $1 and url is null', [bank]) : { rowCount: 0 };
      if (noPage) await addHome(client, id, bank);
    });
  }));

  /** What somebody else has decided or a round has replaced in the meantime is left out. Only when nothing is left, it is an error. */
  const decide = (status: 'live' | 'rejected') => json(async (req) => {
    const { ids: chosen } = parse(heldInput, req.body);
    await transaction(db, async (client) => {
      // The items first, in the same order as a round, so that the two never wait for each other.
      await client.query('select 1 from price_items where id in (select item_id from price_values where id = any($1::uuid[])) order by id for update', [chosen]);
      if (status === 'live') {
        await client.query(
          `delete from price_values old using price_values v where v.id = any($1::uuid[]) and v.status = 'held'
             and old.item_id = v.item_id and old.origin = v.origin and old.day = v.day and old.status = 'live'`, [chosen]);
      }
      const { rowCount } = await client.query(
        `update price_values set status = $2, saved_at = clock_timestamp() where id = any($1::uuid[]) and status = 'held'`, [chosen, status]);
      if (!rowCount) throw new ApiError('not_found', 'These prices no longer wait. Please load the page again.');
    });
  });
  router.post('/prices/approve', body, decide('live'));
  router.post('/prices/reject', body, decide('rejected'));
  return router;
}
