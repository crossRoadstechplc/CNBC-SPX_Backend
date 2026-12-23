-- Exchange rates that arrive by themselves (src/rates.ts): the official US dollar rate as a market figure, and what banks pay and ask.

-- Set for a figure whose values come from an outside service. Its name is only for people.
alter table public.figures add column feed text unique check (feed in ('usd_official'));
alter table public.figures add constraint figures_feed_not_sample check (feed is null or not is_sample);

-- First on the board: position 0, with everything else behind it.
update public.figures set position = position + 1 where exists (select 1 from public.figures where position <= 0);
insert into public.figures (name, market_group, unit, decimals, source, position, on_board, visible, feed)
values ('US dollar', 'currency', 'ETB', 3, 'National Bank of Ethiopia', 0, true, true, 'usd_official');

create table public.bank_rate_sets (
  effective_at timestamptz primary key,
  source text not null,
  -- [{"bank": text, "buying": number, "selling": number}], checked by the API.
  rates jsonb not null check (jsonb_typeof(rates) = 'array')
);

-- The temporary content once had an invented US dollar. The real one takes its place in topics and articles.
create function private.replace_sample_dollar() returns void
language plpgsql set search_path = '' as $$
declare
  invented constant uuid := '86e9a911-c442-809b-81c5-d5995309e942';
  real_one uuid;
begin
  if not exists (select 1 from public.figures where id = invented and is_sample) then return; end if;
  select id into strict real_one from public.figures where feed = 'usd_official';
  update public.topic_figures x set figure_id = real_one where figure_id = invented
    and not exists (select 1 from public.topic_figures y where y.topic = x.topic and y.figure_id = real_one);
  update public.article_figures x set figure_id = real_one where figure_id = invented
    and not exists (select 1 from public.article_figures y where y.article_id = x.article_id and y.figure_id = real_one);
  delete from public.figures where id = invented;
end $$;
select private.replace_sample_dollar();

-- Also when an older copy of the add-samples command adds it after this migration: at its commit, once its links are there.
create function private.on_sample_dollar() returns trigger
language plpgsql set search_path = '' as $$
begin
  perform private.replace_sample_dollar();
  return null;
end $$;
create constraint trigger replace_sample_dollar after insert on public.figures
  deferrable initially deferred for each row
  when (new.id = '86e9a911-c442-809b-81c5-d5995309e942') execute function private.on_sample_dollar();
