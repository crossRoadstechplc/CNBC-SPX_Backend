-- Prices of currencies, commodities and shares (src/prices/): outlets whose pages are read, the items, and what each outlet said on each day.

create table public.price_sources (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('currency', 'commodity', 'share')),
  name text not null check (name ~ '\S' and char_length(name) <= 100),
  url text not null check (url like 'https://%' and char_length(url) <= 2000),
  enabled boolean not null default true,
  -- The first outlet in this order with a new enough price is the one that is shown.
  position integer not null default 0,
  last_checked_at timestamptz,
  last_success_at timestamptz,
  problem text,
  -- Since when this is the page that is read. After a change, the first price of every item waits for a person again.
  page_since timestamptz not null default now(),
  constraint price_sources_once unique (kind, url)
);

create table public.price_items (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('currency', 'commodity', 'share')),
  name text not null check (name ~ '\S' and char_length(name) <= 100),
  code text not null default '' check (char_length(code) <= 12),
  unit text not null default '' check (char_length(unit) <= 30),
  decimals integer not null default 2 check (decimals between 0 and 6),
  position integer not null default 0,
  on_home boolean not null default false,
  visible boolean not null default true,
  problem text,
  -- Like page_since: another code or unit is another thing.
  meaning_since timestamptz not null default now()
);
create unique index price_items_name_once on public.price_items (kind, lower(name));
create unique index price_items_code_once on public.price_items (kind, upper(code)) where code <> '';

create table public.price_values (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.price_items (id) on delete cascade,
  -- Null: typed by an admin, who also names the source. What an outlet said goes away with the outlet.
  source_id uuid references public.price_sources (id) on delete cascade,
  typed_name text check (typed_name ~ '\S' and char_length(typed_name) <= 100),
  typed_url text check (typed_url like 'https://%' and char_length(typed_url) <= 2000),
  -- One value that can be compared and indexed, also when it was typed.
  origin uuid not null generated always as (coalesce(source_id, '00000000-0000-0000-0000-000000000000')) stored,
  -- The day in Addis Ababa that the price is for.
  day date not null,
  as_of timestamptz not null,
  -- For a currency this is buying, in birr for one unit.
  value double precision not null check (value > 0 and value < 1e12),
  selling double precision check (selling >= value and selling < 1e12),
  -- Held and rejected ones are never shown.
  status text not null check (status in ('live', 'held', 'rejected')),
  reason text check (reason in ('first', 'jump')),
  previous double precision,
  saved_at timestamptz not null default now(),
  constraint price_values_typed check ((source_id is null) = (typed_name is not null) and (source_id is null or typed_url is null)),
  constraint price_values_held_reason check (status <> 'held' or (reason is not null and source_id is not null))
);
-- One price a day from each outlet. Also finds the newest ones.
create unique index price_values_live on public.price_values (item_id, origin, day desc) where status = 'live';
create unique index price_values_held on public.price_values (item_id, origin) where status = 'held';
create index price_values_rejected on public.price_values (item_id, origin, saved_at desc) where status = 'rejected';
create index price_values_source on public.price_values (source_id);

create table public.prices (
  only_row boolean primary key default true check (only_row),
  automatic boolean not null default true,
  -- Goes up when it is switched off, which ends an automatic round that is going on.
  stops integer not null default 0,
  -- The one round that is going on. It renews its time as it works, so one that died with its server frees the place.
  run_id uuid,
  running_until timestamptz,
  last_run_at timestamptz,
  problem text,
  -- When the next automatic rounds are due: currencies and commodities in the morning, shares after trading.
  next_main_at timestamptz not null default (((now() at time zone 'Africa/Addis_Ababa')::date + time '09:00') at time zone 'Africa/Addis_Ababa'),
  next_share_at timestamptz not null default (((now() at time zone 'Africa/Addis_Ababa')::date + time '17:00') at time zone 'Africa/Addis_Ababa')
);
insert into public.prices default values;

insert into public.price_sources (kind, name, url, enabled, position) values
  ('currency', 'Bank of Abyssinia', 'https://www.bankofabyssinia.com/exchange-rate-2/', true, 1),
  ('currency', 'Dashen Bank', 'https://dashenbanksc.com/daily-exchange-rates/', true, 2),
  -- Off until it has given its permission, as its terms ask.
  ('share', 'Ethiopian Stock Market', 'https://ethiopianstockmarket.com/market', false, 1);

insert into public.price_items (kind, name, code, unit, decimals, position, on_home) values
  ('currency', 'US dollar', 'USD', 'birr', 2, 1, true),
  ('currency', 'Euro', 'EUR', 'birr', 2, 2, true),
  ('currency', 'British pound', 'GBP', 'birr', 2, 3, true),
  ('currency', 'UAE dirham', 'AED', 'birr', 2, 4, true),
  ('currency', 'Chinese yuan', 'CNY', 'birr', 2, 5, true),
  ('currency', 'Saudi riyal', 'SAR', 'birr', 2, 6, false),
  ('currency', 'Swiss franc', 'CHF', 'birr', 2, 7, false),
  ('currency', 'Canadian dollar', 'CAD', 'birr', 2, 8, false),
  ('currency', 'Japanese yen', 'JPY', 'birr', 4, 9, false),
  ('currency', 'Kenyan shilling', 'KES', 'birr', 4, 10, false),
  ('commodity', 'Coffee Arabica', 'ARABICA', 'USD per pound', 2, 1, true),
  ('commodity', 'Gold', 'GOLD', 'USD per ounce', 2, 2, true),
  ('commodity', 'Sesame', 'SESAME', 'USD per tonne', 2, 3, true),
  ('commodity', 'Crude oil Brent', 'BRENT', 'USD per barrel', 2, 4, true),
  ('commodity', 'Wheat', 'WHEAT', 'USD per tonne', 2, 5, true),
  ('share', 'Ethio Telecom', 'TELE', 'birr', 2, 1, true),
  ('share', 'Awash Bank', 'AWAB', 'birr', 2, 2, true),
  ('share', 'Bank of Abyssinia', 'BOAX', 'birr', 2, 3, true),
  ('share', 'Gadaa Bank', 'GDAB', 'birr', 2, 4, true),
  ('share', 'Wegagen Bank', 'WGBX', 'birr', 2, 5, true),
  ('share', 'Abay Bank', 'ABAYB', 'birr', 2, 6, false),
  ('share', 'Sidama Bank', 'SIDAX', 'birr', 2, 7, false),
  ('share', 'Awash Insurance', 'AWIN', 'birr', 2, 8, false);
