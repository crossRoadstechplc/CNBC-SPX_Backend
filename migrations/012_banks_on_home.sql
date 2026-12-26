-- Several banks on the homepage, and prices by hand that belong to a bank.

alter table public.price_sources
  -- Which outlets of currencies visitors can choose from on the homepage, and a short name for that small place.
  add column on_home boolean not null default false,
  add column short_name text not null default '' check (char_length(short_name) <= 40),
  add constraint price_sources_home_currency check (not on_home or kind = 'currency'),
  -- Without a page it is a bank whose prices are only typed. The unique rule about pages does not count those.
  alter column url drop not null,
  add constraint price_sources_page check (url is not null or kind = 'currency');

alter table public.price_values
  add column by_hand boolean not null default false,
  -- When it took the place of a price that was read that day: when that one was saved. So the outlet still counts as one whose prices a person has seen.
  add column read_at timestamptz,
  drop constraint price_values_typed,
  add constraint price_values_typed check ((source_id is null) = (typed_name is not null) and (source_id is null or by_hand or (typed_url is null and read_at is null)));
update public.price_values set by_hand = true where source_id is null;

-- Typed prices of currencies go to the bank with the name that was typed as their source, or to a new bank.
insert into public.price_sources (kind, name, position)
select 'currency', btrim(t.name), (select coalesce(max(position), 0) from public.price_sources where kind = 'currency') + row_number() over (order by t.first, t.name)
from (
  select (array_agg(v.typed_name order by v.saved_at desc))[1] as name, min(v.saved_at) as first
  from public.price_values v join public.price_items i on i.id = v.item_id
  where i.kind = 'currency' and v.source_id is null group by lower(btrim(v.typed_name))) t
where not exists (select 1 from public.price_sources s where s.kind = 'currency' and lower(btrim(s.name)) = lower(btrim(t.name)));

create temporary table typed_to_bank on commit drop as
select v.id, v.item_id, v.day,
  (select s.id from public.price_sources s where s.kind = 'currency' and lower(btrim(s.name)) = lower(btrim(v.typed_name)) order by s.enabled desc, s.position, s.id limit 1) as bank
from public.price_values v join public.price_items i on i.id = v.item_id where i.kind = 'currency' and v.source_id is null;

-- Where the bank has a price for that day already, the typed one stays. What still waits for an admin and is not newer is answered by it.
update public.price_values v set read_at = old.saved_at from typed_to_bank t
  join public.price_values old on old.item_id = t.item_id and old.source_id = t.bank and old.day = t.day and old.status = 'live' where v.id = t.id;
delete from public.price_values old using typed_to_bank t
  where old.item_id = t.item_id and old.source_id = t.bank and (old.status = 'live' and old.day = t.day or old.status = 'held' and old.day <= t.day);
update public.price_values v set source_id = t.bank, typed_name = null from typed_to_bank t where v.id = t.id;
drop table typed_to_bank;

-- The banks that visitors see today. Later ones are chosen by an admin.
update public.price_sources set on_home = true where kind = 'currency' and enabled;
