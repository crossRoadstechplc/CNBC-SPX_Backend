-- How often a video was played on our own site and apps (src/views.ts). Only the number is kept, never who watched.
alter table public.content add column view_count integer not null default 0 check (view_count >= 0);
