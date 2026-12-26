-- Each outlet of currencies has its own choice of currencies for the homepage, at most 5 (src/prices/routes.ts).
create table public.price_home (
  source_id uuid not null references public.price_sources (id) on delete cascade,
  item_id uuid not null references public.price_items (id) on delete cascade,
  primary key (source_id, item_id)
);
create index price_home_item on public.price_home (item_id);

-- All start with the currencies that are on the homepage now, so visitors see no change.
insert into public.price_home (source_id, item_id)
select s.id, i.id from public.price_sources s
cross join (select id from public.price_items where kind = 'currency' and on_home
  order by visible desc, exists (select 1 from public.price_values where item_id = price_items.id and status = 'live') desc, position, name, id limit 5) i
where s.kind = 'currency';

comment on column public.price_items.on_home is 'For currencies only as long as there is no outlet of currencies. Otherwise see price_home.';
