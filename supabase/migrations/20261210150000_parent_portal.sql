-- Portalul pentru părinți (portal.html): identitatea familiei, drepturile și citirile/scrierile permise.
-- Rulează după 20261210120000_discounts_groups_rules.sql. E ADITIVĂ și se poate rula de mai multe ori:
-- nu schimbă și nu șterge nicio politică „admin full access” și nicio coloană existentă.
--
-- Pe scurt:
--   * Un părinte = un cont din Supabase Auth (creat de admin prin funcția parent-access), cu email CONFIRMAT,
--     legat de rândul din members cu același email (fără diferență între litere mari și mici). my_member_id().
--   * Părintele NU primește SELECT direct pe members / payments / sessions / program_* / media_files:
--     citește doar prin funcțiile portal_* (SECURITY DEFINER), care întorc exact câmpurile de care are nevoie
--     portalul și numai pentru familia lui. Așa nu ajung la el notes, custom_price, source, reminded etc.
--   * Citire directă (PostgREST) doar pentru conținut public: articolele publicate (blog_posts) și oferta vizibilă (offers).
--   * Scrieri: update_my_profile() (telefon, opțional numele părintelui), progresul la lecții (lesson_progress,
--     doar pe propria familie) și rezervarea la sesiunea gratuită (insert în bookings cu status „nou”, ca formularul de pe site).
--   * Storage wix-media: link semnat doar pentru fișierele la care familia are drept (can_read_media()).
--
-- Drepturi:
--   acces activ     = plan <> 'none' și expires >= azi (ora României) — exact ca „activ / trial / expiră curând” din CRM
--   program + Zoom  = acces activ pe plan standard | family | trial
--   materiale (PDF) = acces activ pe plan materiale
--   ebook           = o încasare kind = 'produs' cu product_id = offers.id pe familie (member_id) sau pe emailul ei
--                     (buyer_email, când vânzarea nu a fost legată de membru); un ebook cumpărat rămâne al familiei
--                     și după ce expiră abonamentul.

-- ---------- fișierele din wix-media: de ce drept țin ----------
-- Un fișier fără una dintre aceste legături NU apare în portal (și nu primește link semnat).
alter table public.media_files add column if not exists portal_plan text;  -- 'materiale' | 'program' | null
alter table public.media_files add column if not exists offer_id    text;  -- offers.id al ebook-ului (fără FK, ca la payments)
alter table public.media_files drop constraint if exists media_files_portal_plan_check;
alter table public.media_files
  add constraint media_files_portal_plan_check check (portal_plan is null or portal_plan in ('materiale', 'program'));
create index if not exists media_files_storage_path_idx on public.media_files (storage_path);
create index if not exists media_files_offer_id_idx on public.media_files (offer_id);
create index if not exists members_email_lower_idx on public.members (lower(email));

comment on column public.media_files.portal_plan is
  'portal: materiale = îl primesc familiile cu abonamentul Materiale activ; program = cele cu STANDARD/FAMILY/trial activ; null = doar adminii';
comment on column public.media_files.offer_id is
  'portal: offers.id al ebook-ului; fișierul îl primesc familiile care au cumpărat ebook-ul';

-- ---------- progresul la lecții ----------
-- Un rând = lecție terminată de familie. Singurul tabel pe care părintele îl scrie direct
-- (doar pentru propria familie, doar cu acces la program; politicile sunt mai jos). Se poate folosi și set_lesson_done().
create table if not exists public.lesson_progress (
  member_id text not null references public.members (id) on delete cascade,
  lesson_id text not null references public.program_lessons (id) on delete cascade,
  done_at   timestamptz not null default now(),
  primary key (member_id, lesson_id)
);
create index if not exists lesson_progress_lesson_id_idx on public.lesson_progress (lesson_id);
alter table public.lesson_progress enable row level security;

-- ---------- ajutoare (fără date sensibile: întorc doar id-ul propriu sau da/nu despre propria familie) ----------

-- azi, ora României (baza de date rulează în UTC)
create or replace function public.ro_today()
returns date
language sql
stable
set search_path = ''
as $$
  select (now() at time zone 'Europe/Bucharest')::date;
$$;

-- grupa după vârstă, ca în CRM: 1 = până la 7 ani, 2 = 8–11, 3 = 12+; fără vârstă = null
create or replace function public.age_group(p_age numeric)
returns int
language sql
immutable
set search_path = ''
as $$
  select case when p_age is null then null when p_age <= 7 then 1 when p_age <= 11 then 2 else 3 end;
$$;

-- familia contului logat: rândul din members cu emailul contului (confirmat). null = cont fără familie.
-- Dacă același email e pe mai multe rânduri, câștigă cel cu accesul cel mai lung, apoi cel mai nou.
create or replace function public.my_member_id()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select m.id
    from auth.users u
    join public.members m on lower(m.email) = lower(u.email)
   where u.id = auth.uid()
     and u.email_confirmed_at is not null
     and coalesce(trim(u.email), '') <> ''
   order by (m.expires is null), m.expires desc, m.created desc, m.id
   limit 1;
$$;

create or replace function public.my_access_active()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select m.plan <> 'none' and m.expires is not null and m.expires >= public.ro_today()
      from public.members m
     where m.id = public.my_member_id()), false);
$$;

-- programul online (lecțiile) și linkurile Zoom: STANDARD / FAMILY / trial, cu acces activ
create or replace function public.my_program_access()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select m.plan in ('standard', 'family', 'trial') and m.expires is not null and m.expires >= public.ro_today()
      from public.members m
     where m.id = public.my_member_id()), false);
$$;

-- materialele educaționale (PDF): abonamentul Materiale, cu acces activ
create or replace function public.my_materials_access()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select m.plan = 'materiale' and m.expires is not null and m.expires >= public.ro_today()
      from public.members m
     where m.id = public.my_member_id()), false);
$$;

-- a cumpărat familia ebook-ul acesta? (încasare „produs” pe familie sau pe emailul ei)
create or replace function public.my_owns_offer(p_offer_id text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.members m
      join public.payments p
        on p.kind = 'produs'
       and p.product_id = p_offer_id
       and (p.member_id = m.id
            or (p.member_id is null and m.email <> '' and lower(p.buyer_email) = lower(m.email)))
     where m.id = public.my_member_id());
$$;

-- poate familia logată să primească un link semnat pentru fișierul acesta din wix-media?
create or replace function public.can_read_media(p_path text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(p_path, '') <> ''
     and public.my_member_id() is not null
     and exists (
       select 1 from public.media_files f
        where f.storage_path = p_path
          and (   (f.portal_plan = 'materiale' and public.my_materials_access())
               or (f.portal_plan = 'program'   and public.my_program_access())
               or (f.offer_id is not null      and public.my_owns_offer(f.offer_id))));
$$;

-- ---------- citirile portalului (RPC) ----------

-- Contul meu / Acasă: datele familiei, fără notes, custom_price, source, program.
-- children = [{"name": ..., "age": ..., "group": 1|2|3|null}]. Niciun rând = contul nu e legat de o familie.
create or replace function public.portal_me()
returns table (
  id               text,
  parent           text,
  email            text,
  phone            text,
  children         jsonb,
  plan             text,
  expires          date,
  access_active    boolean,
  program_access   boolean,
  live_access      boolean,
  materials_access boolean,
  days_left        int
)
language sql
stable
security definer
set search_path = ''
as $$
  select m.id, m.parent, m.email, m.phone,
         coalesce((
           select jsonb_agg(jsonb_build_object(
                    'name', c ->> 'name',
                    'age', case when (c ->> 'age') ~ '^\d{1,3}(\.\d+)?$' then (c ->> 'age')::numeric end,
                    'group', public.age_group(case when (c ->> 'age') ~ '^\d{1,3}(\.\d+)?$' then (c ->> 'age')::numeric end))
                  order by ord)
             from jsonb_array_elements(case when jsonb_typeof(m.children) = 'array' and jsonb_array_length(m.children) > 0
                                            then m.children
                                            when coalesce(trim(m.child), '') <> ''
                                            then jsonb_build_array(jsonb_build_object('name', m.child, 'age', m.age))
                                            else '[]'::jsonb end) with ordinality as x(c, ord)), '[]'::jsonb),
         m.plan, m.expires,
         public.my_access_active(), public.my_program_access(), public.my_program_access(), public.my_materials_access(),
         case when m.expires is null then null else (m.expires - public.ro_today()) end
    from public.members m
   where m.id = public.my_member_id();
$$;

-- Contul meu: istoricul plăților familiei (abonamente și ebook-uri), cel mai nou primul.
create or replace function public.portal_payments()
returns table (
  id           text,
  date         date,
  amount       numeric,
  kind         text,
  plan         text,
  product_id   text,
  product_name text,
  method       text,
  list_price   numeric,
  discount     numeric,
  coupon_code  text
)
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.date, p.amount, p.kind, p.plan, p.product_id, o.name, p.method, p.list_price, p.discount, p.coupon_code
    from public.members m
    join public.payments p
      on p.member_id = m.id
      or (p.member_id is null and p.kind = 'produs' and m.email <> '' and lower(p.buyer_email) = lower(m.email))
    left join public.offers o on o.id = p.product_id
   where m.id = public.my_member_id()
   order by p.date desc, p.id;
$$;

-- Calendar / Acasă: sesiunile pentru grupele copiilor familiei și cele pentru toate grupele.
-- zoom = linkul doar cu acces la program (altfel null). Implicit: ultimele 31 de zile + următoarele 180.
create or replace function public.portal_sessions(p_from date default null, p_to date default null)
returns table (
  id           text,
  title        text,
  start_at     text,
  group_no     text,
  type         text,
  zoom         text,
  for_my_group boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  with me as (
    select m.* from public.members m where m.id = public.my_member_id()
  ), grp as (
    select public.age_group(case when (c ->> 'age') ~ '^\d{1,3}(\.\d+)?$' then (c ->> 'age')::numeric end)::text as g
      from me, jsonb_array_elements(case when jsonb_typeof(me.children) = 'array' then me.children else '[]'::jsonb end) c
    union
    select public.age_group(me.age)::text from me
    union
    select me.group_no::text from me
  )
  select s.id, s.title, s.start_at, s.group_no, s.type,
         case when public.my_program_access() and coalesce(s.zoom, '') <> '' then s.zoom end,
         s.group_no <> 'toate'
    from public.sessions s
   where exists (select 1 from me)
     and (s.group_no = 'toate' or s.group_no in (select g from grp where g is not null))
     and s.start_at >= to_char(coalesce(p_from, public.ro_today() - 31), 'YYYY-MM-DD')
     and s.start_at <  to_char(coalesce(p_to, public.ro_today() + 180) + 1, 'YYYY-MM-DD')
   order by s.start_at, s.id;
$$;

-- Cursurile mele: secțiunile programului (doar cu acces la program).
create or replace function public.portal_sections()
returns table (id text, program_id text, program_name text, title text, "position" int)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.program_id, s.program_name, s.title, s.position
    from public.program_sections s
   where public.my_program_access()
   order by s.position, s.id;
$$;

-- Cursurile mele: lecțiile, fără conținut (html / video_url vin din portal_lesson), cu progresul familiei.
create or replace function public.portal_lessons()
returns table (
  id           text,
  section_id   text,
  "position"   int,
  kind         text,
  title        text,
  image_url    text,
  duration_sec int,
  has_video    boolean,
  done_at      timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select l.id, l.section_id, l.position, l.kind, l.title, l.image_url, l.duration_sec,
         coalesce(l.video_url, '') <> '', lp.done_at
    from public.program_lessons l
    join public.program_sections s on s.id = l.section_id
    left join public.lesson_progress lp on lp.lesson_id = l.id and lp.member_id = public.my_member_id()
   where public.my_program_access()
   order by s.position, s.id, l.position, l.id;
$$;

-- Lecție: conținutul (html NESANITIZAT din Wix: portalul îl trece prin DOMPurify), video, anterioara / următoarea.
create or replace function public.portal_lesson(p_id text)
returns table (
  id            text,
  section_id    text,
  section_title text,
  "position"    int,
  kind          text,
  title         text,
  html          text,
  image_url     text,
  video_url     text,
  duration_sec  int,
  prev_id       text,
  next_id       text,
  done_at       timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  with ord as (
    select l.id,
           lag(l.id)  over w as prev_id,
           lead(l.id) over w as next_id
      from public.program_lessons l
      join public.program_sections s on s.id = l.section_id
    window w as (order by s.position, s.id, l.position, l.id)
  )
  select l.id, l.section_id, s.title, l.position, l.kind, l.title, l.html, l.image_url, l.video_url, l.duration_sec,
         o.prev_id, o.next_id, lp.done_at
    from public.program_lessons l
    join public.program_sections s on s.id = l.section_id
    join ord o on o.id = l.id
    left join public.lesson_progress lp on lp.lesson_id = l.id and lp.member_id = public.my_member_id()
   where l.id = p_id
     and public.my_program_access();
$$;

-- Biblioteca: ebook-urile la vânzare (visible) și cele cumpărate de familie (chiar dacă nu mai sunt la vânzare).
create or replace function public.portal_ebooks()
returns table (
  id           text,
  name         text,
  description  text,
  price        numeric,
  currency     text,
  image_url    text,
  url          text,
  owned        boolean,
  purchased_on date,
  file_count   int
)
language sql
stable
security definer
set search_path = ''
as $$
  select o.id, o.name, o.description, o.price, o.currency, o.image_url, o.url,
         pp.first_date is not null, pp.first_date,
         case when pp.first_date is null then 0
              else (select count(*) from public.media_files f
                     where f.offer_id = o.id and coalesce(f.storage_path, '') <> '')::int end
    from public.members m
    cross join public.offers o
    left join lateral (
      select min(p.date) as first_date
        from public.payments p
       where p.kind = 'produs' and p.product_id = o.id
         and (p.member_id = m.id
              or (p.member_id is null and m.email <> '' and lower(p.buyer_email) = lower(m.email)))
    ) pp on true
   where m.id = public.my_member_id()
     and o.kind = 'ebook'
     and (o.visible or pp.first_date is not null)
   order by (pp.first_date is null), o.name, o.id;
$$;

-- Biblioteca: fișierele din wix-media la care familia are drept (pentru link semnat: storage_path).
-- access = 'materiale' | 'program' | 'ebook' (de unde vine dreptul).
create or replace function public.portal_files()
returns table (
  id           text,
  name         text,
  media_type   text,
  mime         text,
  size_bytes   bigint,
  thumb_url    text,
  storage_path text,
  offer_id     text,
  access       text
)
language sql
stable
security definer
set search_path = ''
as $$
  select f.id, f.name, f.media_type, f.mime, f.size_bytes, f.thumb_url, f.storage_path, f.offer_id,
         case when f.offer_id is not null and public.my_owns_offer(f.offer_id) then 'ebook'
              when f.portal_plan = 'materiale' and public.my_materials_access() then 'materiale'
              else 'program' end
    from public.media_files f
   where public.can_read_media(f.storage_path)
   order by f.name, f.id;
$$;

-- ---------- scrierile portalului ----------

-- Contul meu: telefonul (și, opțional, numele părintelui). Copiii, planul, accesul și emailul le schimbă doar adminul.
-- p_parent = null → numele rămâne neschimbat. Întoarce {"phone": ..., "parent": ...}.
create or replace function public.update_my_profile(p_phone text, p_parent text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id     text := public.my_member_id();
  v_phone  text := regexp_replace(trim(coalesce(p_phone, '')), '\s+', ' ', 'g');
  v_parent text := case when p_parent is null then null else regexp_replace(trim(p_parent), '\s+', ' ', 'g') end;
  v_out    jsonb;
begin
  if v_id is null then
    raise exception 'Contul tău nu e legat de o familie din CRM.' using errcode = '42501';
  end if;
  if length(v_phone) > 32
     or v_phone !~ '^[0-9+() ./-]*$'
     or (v_phone <> '' and length(regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6) then
    raise exception 'Numărul de telefon nu e valid. Folosește doar cifre, spații și + ( ) - . /' using errcode = '22023';
  end if;
  if v_parent is not null and (length(v_parent) < 2 or length(v_parent) > 80 or v_parent ~ '[<>{}]|[[:cntrl:]]') then
    raise exception 'Numele trebuie să aibă între 2 și 80 de caractere, fără simboluri speciale.' using errcode = '22023';
  end if;

  update public.members m
     set phone  = v_phone,
         parent = coalesce(v_parent, m.parent)
   where m.id = v_id
  returning jsonb_build_object('phone', m.phone, 'parent', m.parent) into v_out;
  return v_out;
end;
$$;

-- Progresul la lecții: politicile și drepturile tabelului lesson_progress.
-- (tabelul lesson_progress e creat mai sus, înaintea funcțiilor care îl citesc)

drop policy if exists "admin full access" on public.lesson_progress;
create policy "admin full access" on public.lesson_progress for all to authenticated
  using ((select public.is_crm_admin())) with check ((select public.is_crm_admin()));
drop policy if exists "parent reads own progress" on public.lesson_progress;
create policy "parent reads own progress" on public.lesson_progress for select to authenticated
  using (member_id = (select public.my_member_id()));
drop policy if exists "parent marks own progress" on public.lesson_progress;
create policy "parent marks own progress" on public.lesson_progress for insert to authenticated
  with check (member_id = (select public.my_member_id()) and (select public.my_program_access()));
drop policy if exists "parent unmarks own progress" on public.lesson_progress;
create policy "parent unmarks own progress" on public.lesson_progress for delete to authenticated
  using (member_id = (select public.my_member_id()));

revoke all on public.lesson_progress from public, anon, authenticated;
grant select, insert, delete on public.lesson_progress to authenticated;
grant all on public.lesson_progress to service_role;

-- marchează / demarchează o lecție ca terminată; întoarce starea nouă (true = terminată)
create or replace function public.set_lesson_done(p_lesson_id text, p_done boolean default true)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id text := public.my_member_id();
begin
  if v_id is null then
    raise exception 'Contul tău nu e legat de o familie din CRM.' using errcode = '42501';
  end if;
  if not public.my_program_access() then
    raise exception 'Accesul la program nu e activ. Pentru reînnoire, scrie-i Rominei.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.program_lessons l where l.id = p_lesson_id) then
    raise exception 'Lecția nu există.' using errcode = '22023';
  end if;
  if coalesce(p_done, true) then
    insert into public.lesson_progress (member_id, lesson_id) values (v_id, p_lesson_id)
    on conflict (member_id, lesson_id) do nothing;
    return true;
  end if;
  delete from public.lesson_progress lp where lp.member_id = v_id and lp.lesson_id = p_lesson_id;
  return false;
end;
$$;

-- ---------- citire directă: doar conținut public, doar pentru părinți legați de o familie ----------
drop policy if exists "parents read published posts" on public.blog_posts;
create policy "parents read published posts" on public.blog_posts for select to authenticated
  using (published_at is not null and published_at <= now() and (select public.my_member_id()) is not null);

drop policy if exists "parents read visible offers" on public.offers;
create policy "parents read visible offers" on public.offers for select to authenticated
  using (visible and (select public.my_member_id()) is not null);

-- rezervarea la sesiunea gratuită din portal: ca formularul de pe site (doar insert, status „nou”, fără citire).
-- Politica pentru anon rămâne; aceasta acoperă părinții logați (rolul authenticated). Clientul NU cere înapoi rândul.
drop policy if exists "parent: new booking" on public.bookings;
create policy "parent: new booking" on public.bookings for insert to authenticated
  with check (status = 'nou' and (select public.my_member_id()) is not null);

-- ---------- storage: link semnat doar pentru fișierele permise ----------
drop policy if exists "parents read allowed wix-media" on storage.objects;
create policy "parents read allowed wix-media" on storage.objects for select to authenticated
  using (bucket_id = 'wix-media' and public.can_read_media(name));

-- ---------- pentru funcția parent-access (doar service_role): contul Auth după email ----------
create or replace function public.admin_find_auth_user(p_email text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select u.id from auth.users u
   where lower(u.email) = lower(trim(coalesce(p_email, '')))
   order by u.created_at
   limit 1;
$$;

-- ---------- drepturi de execuție (minime) ----------
-- Supabase dă implicit EXECUTE tuturor rolurilor pe funcțiile noi din public; le luăm înapoi.
do $$
declare f text;
begin
  foreach f in array array[
    'public.ro_today()', 'public.age_group(numeric)', 'public.my_member_id()', 'public.my_access_active()',
    'public.my_program_access()', 'public.my_materials_access()', 'public.my_owns_offer(text)',
    'public.can_read_media(text)', 'public.portal_me()', 'public.portal_payments()',
    'public.portal_sessions(date, date)', 'public.portal_sections()', 'public.portal_lessons()',
    'public.portal_lesson(text)', 'public.portal_ebooks()', 'public.portal_files()',
    'public.update_my_profile(text, text)', 'public.set_lesson_done(text, boolean)']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;

revoke all on function public.admin_find_auth_user(text) from public, anon, authenticated;
grant execute on function public.admin_find_auth_user(text) to service_role;
