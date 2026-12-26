-- Takes away the temporary content: everything that carries the sample mark, and nothing else. On a database without samples it changes nothing there.
-- Their likes, comments, values and links go with them. Real items that used a sample writer, video, word or figure stay, without it.
delete from public.content where is_sample;
delete from public.figures where is_sample;
delete from public.terms where is_sample;
delete from public.writers where is_sample;

-- The homepage names its items inside its settings, where no foreign key looks after them. The API skips what is gone; here the ids go too.
create function private.homepage_without_missing(s jsonb) returns jsonb
language sql stable set search_path = '' as $$
  select s
    || jsonb_build_object(
      'nextVideoIds', (select coalesce(jsonb_agg(x.v order by x.n), '[]') from jsonb_array_elements(s->'nextVideoIds') with ordinality x (v, n)
        where exists (select 1 from public.content c where c.id::text = x.v #>> '{}')),
      'five', (select coalesce(jsonb_agg(x.v order by x.n), '[]') from jsonb_array_elements(s->'five') with ordinality x (v, n)
        where exists (select 1 from public.content c where c.id::text = x.v->>'articleId')),
      'topStoryId', (select to_jsonb(c.id) from public.content c where c.id::text = s->>'topStoryId'))
    -- The headline and the times belong to the chosen video, so they go with it.
    || case when s->'stage'->>'videoId' is null or exists (select 1 from public.content c where c.id::text = s->'stage'->>'videoId') then '{}'
      else '{"stage": {"videoId": null, "headline": "", "summary": "", "startSeconds": 0, "endSeconds": null}}'::jsonb end
$$;
update public.homepage set draft = private.homepage_without_missing(draft), published = private.homepage_without_missing(published);
drop function private.homepage_without_missing(jsonb);

-- The introductions from migration 004, unless an admin has changed them.
update public.topics t set intro = '' from (values
  ('economics', 'Growth, prices, trade and jobs, and what they mean for everyday life.'),
  ('policy', 'The rules and decisions that shape how business is done.'),
  ('finance', 'Banks, savings, loans and insurance, and how money reaches people.'),
  ('markets', 'Shares, bonds, currencies and goods, and why their prices move.'),
  ('industries', 'Farms, factories, energy, transport and the people who build them.'),
  ('technology', 'Digital payments, connections and new tools changing how we work.')) as seeded (slug, intro)
where t.slug = seeded.slug and t.intro = seeded.intro;
