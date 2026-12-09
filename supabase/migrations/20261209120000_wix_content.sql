-- Conținut importat de pe site-ul Wix „Romina Smeu” (parintisicopiide10.com).
-- Doar conținut, fără date personale: blog, programul online (secțiuni + lecții),
-- oferta (abonamente + ebook-uri), campaniile de email și lista fișierelor media.
-- Videoclipurile rămân găzduite pe Wix; aici se păstrează doar linkurile.
-- id = id-ul din Wix, ca importul să poată fi rulat din nou (upsert) fără dubluri.

create table public.blog_posts (
  id            text primary key,
  title         text not null,
  slug          text,
  excerpt       text,
  html          text not null default '',
  categories    text[] not null default '{}',
  tags          text[] not null default '{}',
  cover_url     text,
  url           text,
  minutes       int,
  published_at  timestamptz,
  source        text not null default 'wix',
  imported_at   timestamptz not null default now()
);

create table public.program_sections (
  id           text primary key,
  program_id   text not null,            -- programul online din Wix
  program_name text,
  title        text not null,
  html         text not null default '',
  position     int not null default 0,
  source       text not null default 'wix',
  imported_at  timestamptz not null default now()
);

create table public.program_lessons (
  id            text primary key,
  section_id    text not null,           -- program_sections.id
  position      int not null default 0,  -- ordinea în secțiune
  kind          text not null check (kind in ('article','video')),
  title         text not null,
  html          text not null default '',
  image_url     text,
  video_url     text,                    -- mp4 găzduit pe Wix
  video_wix_id  text,
  duration_sec  int,
  created_at    timestamptz,
  source        text not null default 'wix',
  imported_at   timestamptz not null default now()
);
create index program_lessons_section_id_idx on public.program_lessons (section_id);

-- ce vinde Romina: abonamente lunare (Pricing Plans) și ebook-uri (Stores)
create table public.offers (
  id            text primary key,
  kind          text not null check (kind in ('plan','ebook')),
  name          text not null,
  description   text,
  price         numeric(10,2),
  currency      text not null default 'RON',
  billing_cycle text,                    -- ex. '1 MONTH' la abonamente, null la ebook-uri
  image_url     text,
  url           text,
  slug          text,
  visible       boolean not null default true,
  crm_plan      text,                    -- corespondentul din CRM (materiale | live | program), de stabilit
  created_at    timestamptz,
  source        text not null default 'wix',
  imported_at   timestamptz not null default now()
);

create table public.email_campaigns (
  id            text primary key,
  subject       text,
  title         text,
  status        text,
  visibility    text,
  distribution  text,
  landing_url   text,
  updated_at    timestamptz,
  source        text not null default 'wix',
  imported_at   timestamptz not null default now()
);

create table public.media_files (
  id            text primary key,
  name          text not null,
  media_type    text not null,           -- IMAGE | VIDEO | DOCUMENT | ARCHIVE
  mime          text,
  size_bytes    bigint,
  wix_url       text,
  mp4_720_url   text,                    -- doar la video
  thumb_url     text,
  width         int,
  height        int,
  duration_sec  int,
  storage_path  text,                    -- copia din Supabase Storage (bucket wix-media), dacă există
  created_at    timestamptz,
  source        text not null default 'wix',
  imported_at   timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['blog_posts','program_sections','program_lessons','offers','email_campaigns','media_files']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy "admin full access" on public.%I for all to authenticated
         using ((select public.is_crm_admin())) with check ((select public.is_crm_admin()))', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- copii ale pozelor și documentelor (privat: doar adminii CRM le pot citi)
insert into storage.buckets (id, name, public)
values ('wix-media', 'wix-media', false)
on conflict (id) do nothing;

create policy "crm admins read wix-media" on storage.objects
  for select to authenticated
  using (bucket_id = 'wix-media' and (select public.is_crm_admin()));
