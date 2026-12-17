-- Videourile lecțiilor pe Bunny Stream (protejate): coloanele, legătura lecție → video și funcțiile pentru
-- edge functions video-token (părintele) și bunny-import (adminul). Rulează după 20261210150000_parent_portal.sql.
-- ADITIVĂ și idempotentă (add column if not exists, create or replace): nu schimbă și nu șterge nimic existent,
-- nu atinge funcțiile portal_* și nici politicile. Vezi docs/bunny.md.
--
-- Pe scurt:
--   * media_files (cele 76 de videouri din Wix) primește bunny_video_id (GUID-ul din Bunny) + starea importului.
--     Lecțiile trimit la fișier prin program_lessons.video_wix_id = media_files.id (id-ul fișierului din Wix; așa le-a
--     scris importul Wix). Ca rezervă: același id de fișier Wix citit din video_url (video.wixstatic.com/video/<id>/...).
--   * program_lessons.bunny_video_id (opțional) = un video pus direct în Bunny pentru o lecție; are prioritate.
--   * portal_lesson_video(p): părintele logat (prin tokenul LUI, din edge function video-token) primește GUID-ul
--     videoului unei lecții DOAR dacă are acces la program (my_program_access(), aceeași regulă ca portal_lesson).
--     Linkul de redare (semnat, 2 ore) îl face video-token cu cheia BUNNY_TOKEN_KEY, care nu ajunge în baza de date.
--   * bunny_import_* : doar service_role (edge function bunny-import, după ce verifică adminul cu is_crm_admin).
--   * bunny_config (un singur rând): biblioteca Bunny creată de bunny-import (acțiunea setup) cu cheia de CONT
--     BUNNY_API_KEY: id-ul bibliotecii, cheia API a bibliotecii și cheia de semnare a linkurilor. RLS pornit și NICIUN
--     drept pentru anon / authenticated: doar service_role (edge functions) o citește și o scrie. Cheile nu ajung în browser.

-- ---------- coloane ----------
alter table public.media_files add column if not exists bunny_video_id    text;
alter table public.media_files add column if not exists bunny_status      text;        -- null = neimportat
alter table public.media_files add column if not exists bunny_imported_at timestamptz; -- ultima schimbare de stare
alter table public.media_files add column if not exists bunny_source_url  text;        -- adresa din Wix trimisă la Bunny
alter table public.media_files add column if not exists bunny_error       text;        -- ultimul mesaj de eroare (scurt)

alter table public.program_lessons add column if not exists bunny_video_id text;

alter table public.media_files drop constraint if exists media_files_bunny_status_check;
alter table public.media_files add constraint media_files_bunny_status_check
  check (bunny_status is null or bunny_status in ('queued', 'processing', 'ready', 'error'));
-- GUID-ul ajunge într-o adresă (iframe): doar formatul GUID, litere mici
alter table public.media_files drop constraint if exists media_files_bunny_video_id_check;
alter table public.media_files add constraint media_files_bunny_video_id_check
  check (bunny_video_id is null or bunny_video_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
alter table public.program_lessons drop constraint if exists program_lessons_bunny_video_id_check;
alter table public.program_lessons add constraint program_lessons_bunny_video_id_check
  check (bunny_video_id is null or bunny_video_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
create unique index if not exists media_files_bunny_video_id_key on public.media_files (bunny_video_id) where bunny_video_id is not null;
create index if not exists program_lessons_video_wix_id_idx on public.program_lessons (video_wix_id);

comment on column public.media_files.bunny_video_id is 'Bunny Stream: GUID-ul videoului din biblioteca BUNNY_LIBRARY_ID (scris de bunny-import)';
comment on column public.media_files.bunny_status is 'Bunny Stream: queued (trimis, Bunny îl descarcă) | processing | ready | error';
comment on column public.program_lessons.bunny_video_id is 'Bunny Stream (opțional): video pus direct în Bunny pentru lecție; are prioritate față de media_files';

-- ---------- configurarea Bunny (doar service_role) ----------
create table if not exists public.bunny_config (
  id              boolean primary key default true check (id),   -- un singur rând
  library_id      text check (library_id is null or library_id ~ '^[0-9]{1,12}$'),
  library_name    text,
  library_api_key text,        -- cheia API a bibliotecii (video.bunnycdn.com), citită de setup din Bunny
  token_key       text,        -- cheia de semnare a linkurilor de redare (Token Authentication)
  settings        jsonb not null default '{}'::jsonb,   -- ce a confirmat setup (fără chei): token auth, referreri…
  updated_at      timestamptz not null default now()
);
alter table public.bunny_config enable row level security;
revoke all on public.bunny_config from public, anon, authenticated;
grant all on public.bunny_config to service_role;
comment on table public.bunny_config is 'Bunny Stream: biblioteca folosită de portal (scrisă de bunny-import → setup). Doar service_role; conține chei.';

-- ---------- ajutoare ----------
-- id-ul fișierului Wix dintr-o adresă video.wixstatic.com/video/<id>/... (null pentru altceva)
create or replace function public.wix_video_key(p_url text)
returns text
language sql
immutable
set search_path = ''
as $$
  select substring(coalesce(p_url, '') from '^https://video\.wixstatic\.com/video/([A-Za-z0-9_]{1,100})/');
$$;

-- videoul Bunny al unei lecții (GUID) sau null. Fără verificare de drepturi: o folosesc doar funcțiile de mai jos.
-- Ordinea: GUID-ul pus direct pe lecție, apoi fișierul din media_files (video_wix_id, apoi id-ul din video_url).
-- Un fișier cu importul eșuat (error) nu se redă.
create or replace function public.lesson_bunny_video(p_lesson_id text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
           l.bunny_video_id,
           (select f.bunny_video_id
              from public.media_files f
             where f.media_type = 'VIDEO'
               and f.bunny_video_id is not null
               and coalesce(f.bunny_status, '') <> 'error'
               and (f.id = l.video_wix_id
                    or (public.wix_video_key(l.video_url) is not null and f.id = public.wix_video_key(l.video_url)))
             order by (f.id = l.video_wix_id) desc, f.id
             limit 1))
    from public.program_lessons l
   where l.id = p_lesson_id;
$$;

-- ---------- părintele (edge function video-token, cu tokenul părintelui) ----------
-- p = {"lesson_id": "..."} → {"status": "ok", "video_id": "<guid>"} | {"status": "no_account" | "no_access" | "not_found" | "no_video"}
-- De ce așa (și nu o funcție service_role care primește member_id): familia vine din auth.uid() al tokenului, prin
-- my_member_id() / my_program_access(), exact ca la portal_lesson; nimeni nu poate cere videoul „în numele” altei
-- familii, iar video-token nu are nevoie de cheia service_role. GUID-ul singur nu redă nimic (Bunny cere token semnat).
create or replace function public.portal_lesson_video(p jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_lesson text := left(coalesce(p ->> 'lesson_id', ''), 200);
  v_video  text;
begin
  if public.my_member_id() is null then
    return jsonb_build_object('status', 'no_account');
  end if;
  if not public.my_program_access() then
    return jsonb_build_object('status', 'no_access');
  end if;
  if v_lesson = '' or not exists (select 1 from public.program_lessons l where l.id = v_lesson) then
    return jsonb_build_object('status', 'not_found');
  end if;
  v_video := public.lesson_bunny_video(v_lesson);
  if v_video is null then
    return jsonb_build_object('status', 'no_video');
  end if;
  return jsonb_build_object('status', 'ok', 'video_id', v_video);
end;
$$;

-- ---------- configurarea (edge functions, doar service_role) ----------
-- citire: {library_id, library_name, library_api_key, token_key, settings} sau {} dacă nu e configurat
create or replace function public.bunny_config_get(p jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select jsonb_build_object('library_id', c.library_id, 'library_name', c.library_name,
                                             'library_api_key', c.library_api_key, 'token_key', c.token_key,
                                             'settings', c.settings, 'updated_at', c.updated_at)
                     from public.bunny_config c where c.id), '{}'::jsonb);
$$;

-- scriere (setup): p = {library_id, library_name, library_api_key?, token_key?, settings?}. O cheie lipsă (null / gol)
-- nu o șterge pe cea salvată; o bibliotecă NOUĂ (alt id) înlocuiește tot rândul. Întoarce starea fără chei.
create or replace function public.bunny_config_save(p jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_lib text := p ->> 'library_id';
begin
  if coalesce(v_lib, '') !~ '^[0-9]{1,12}$' then
    raise exception 'library_id invalid' using errcode = '22023';
  end if;
  insert into public.bunny_config as c (id, library_id, library_name, library_api_key, token_key, settings, updated_at)
  values (true, v_lib, left(p ->> 'library_name', 200), nullif(p ->> 'library_api_key', ''), nullif(p ->> 'token_key', ''),
          coalesce(p -> 'settings', '{}'::jsonb), now())
  on conflict (id) do update
     set library_name    = excluded.library_name,
         library_api_key = case when c.library_id = excluded.library_id then coalesce(excluded.library_api_key, c.library_api_key) else excluded.library_api_key end,
         token_key       = case when c.library_id = excluded.library_id then coalesce(excluded.token_key, c.token_key) else excluded.token_key end,
         settings        = excluded.settings,
         library_id      = excluded.library_id,
         updated_at      = now();
  return (select jsonb_build_object('library_id', c.library_id, 'library_name', c.library_name,
                                    'has_api_key', c.library_api_key is not null, 'has_token_key', c.token_key is not null)
            from public.bunny_config c where c.id);
end;
$$;

-- ---------- importul (edge function bunny-import, doar service_role) ----------
-- Ia (și „rezervă”) până la p.limit videouri de trimis la Bunny: fără GUID și fie neîncepute, fie rămase „queued”
-- de peste 30 de minute (Bunny nu a întors GUID-ul sau funcția s-a oprit), fie cu eroare când p.retry = true.
-- Rândurile luate sunt marcate imediat „queued” (FOR UPDATE SKIP LOCKED): două importuri pornite în același timp nu
-- trimit de două ori același video. url = originalul din Wix (…/file), alt_url = varianta 720p (rezervă).
create or replace function public.bunny_import_claim(p jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_limit int := least(greatest(coalesce((p ->> 'limit')::int, 5), 1), 50);
  v_retry boolean := coalesce((p ->> 'retry')::boolean, false);
  v_out jsonb;
begin
  with pick as (
    select f.id, f.bunny_status as prev_status, f.bunny_source_url as prev_url
      from public.media_files f
     where f.media_type = 'VIDEO'
       and f.bunny_video_id is null
       and (f.bunny_status is null
            or (f.bunny_status = 'queued' and coalesce(f.bunny_imported_at, '-infinity') < now() - interval '30 minutes')
            or (v_retry and f.bunny_status = 'error'))
     order by (f.bunny_status is null) desc, f.created_at nulls last, f.id
     limit v_limit
       for update skip locked
  ), upd as (
    update public.media_files f
       set bunny_status = 'queued', bunny_imported_at = now()
      from pick
     where f.id = pick.id
    returning f.id, f.name, f.wix_url, f.mp4_720_url, pick.prev_status, pick.prev_url
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', u.id, 'name', u.name,
           'url', case when u.wix_url ~ '^https://' then u.wix_url end,
           'alt_url', case when u.mp4_720_url ~ '^https://' then u.mp4_720_url end,
           'prev_status', u.prev_status, 'prev_url', u.prev_url) order by u.id), '[]'::jsonb)
    into v_out
    from upd u;
  return v_out;
end;
$$;

-- Salvează rezultatul pentru un fișier: p = {id, video_id?, status, source_url?, error?}.
-- Un GUID deja salvat nu se schimbă (nici nu se șterge) de aici; se ignoră un GUID în alt format.
create or replace function public.bunny_import_save(p jsonb)
returns jsonb
language sql
volatile
security definer
set search_path = ''
as $$
  update public.media_files f
     set bunny_video_id    = coalesce(f.bunny_video_id,
                                      case when lower(p ->> 'video_id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                           then lower(p ->> 'video_id') end),
         bunny_status      = case when p ->> 'status' in ('queued', 'processing', 'ready', 'error') then p ->> 'status' else f.bunny_status end,
         bunny_source_url  = coalesce(case when p ->> 'source_url' ~ '^https://' then left(p ->> 'source_url', 1000) end, f.bunny_source_url),
         bunny_error       = case when p ->> 'status' = 'error' then left(coalesce(p ->> 'error', 'eroare'), 300) end,
         bunny_imported_at = now()
   where f.id = p ->> 'id'
     and f.media_type = 'VIDEO'
  returning jsonb_build_object('id', f.id, 'video_id', f.bunny_video_id, 'status', f.bunny_status);
$$;

-- Videourile trimise la Bunny care nu sunt încă gata (pentru actualizarea stării): p = {limit}
create or replace function public.bunny_import_pending(p jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'video_id', x.bunny_video_id) order by x.id), '[]'::jsonb)
    from (select f.id, f.bunny_video_id
            from public.media_files f
           where f.media_type = 'VIDEO'
             and f.bunny_video_id is not null
             and coalesce(f.bunny_status, 'queued') in ('queued', 'processing')
           order by f.bunny_imported_at nulls first, f.id
           limit least(greatest(coalesce((p ->> 'limit')::int, 25), 1), 100)) x;
$$;

-- Numerele pentru cardul din CRM (Setări → Integrări).
--   videos: total, todo (neîncepute), queued, processing, ready, error
--   lessons: video = lecții video; playable = au un video Bunny care nu e în eroare; missing = lecții video fără
--            fișier găsit în media_files și fără GUID direct (trebuie legate manual)
create or replace function public.bunny_import_status(p jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'videos', (select jsonb_build_object(
                 'total',      count(*),
                 'todo',       count(*) filter (where f.bunny_status is null),
                 'queued',     count(*) filter (where f.bunny_status = 'queued'),
                 'processing', count(*) filter (where f.bunny_status = 'processing'),
                 'ready',      count(*) filter (where f.bunny_status = 'ready'),
                 'error',      count(*) filter (where f.bunny_status = 'error'))
                 from public.media_files f where f.media_type = 'VIDEO'),
    'lessons', (select jsonb_build_object(
                  'video',    count(*),
                  'playable', count(*) filter (where public.lesson_bunny_video(l.id) is not null),
                  'missing',  count(*) filter (where l.bunny_video_id is null and not exists (
                                select 1 from public.media_files f
                                 where f.media_type = 'VIDEO'
                                   and (f.id = l.video_wix_id or f.id = public.wix_video_key(l.video_url)))))
                  from public.program_lessons l
                 where l.kind = 'video' or coalesce(l.video_url, '') <> ''),
    'errors', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'error', e.bunny_error) order by e.name), '[]'::jsonb)
                 from (select f.id, f.name, f.bunny_error from public.media_files f
                        where f.media_type = 'VIDEO' and f.bunny_status = 'error' order by f.name limit 20) e),
    -- biblioteca (fără chei): ready = are și cheia API a bibliotecii, și cheia de semnare
    'config', coalesce((select jsonb_build_object('library_id', c.library_id, 'library_name', c.library_name,
                                                  'has_api_key', c.library_api_key is not null, 'has_token_key', c.token_key is not null,
                                                  'ready', c.library_api_key is not null and c.token_key is not null,
                                                  'settings', c.settings, 'updated_at', c.updated_at)
                          from public.bunny_config c where c.id), jsonb_build_object('ready', false)));
$$;

-- ---------- drepturi de execuție ----------
-- Supabase dă implicit EXECUTE tuturor rolurilor pe funcțiile noi din public; le luăm înapoi.
do $$
declare f text;
begin
  -- ajutoare interne: doar service_role (și funcțiile SECURITY DEFINER de mai sus, care rulează ca proprietar)
  foreach f in array array[
    'public.wix_video_key(text)', 'public.lesson_bunny_video(text)',
    'public.bunny_import_claim(jsonb)', 'public.bunny_import_save(jsonb)', 'public.bunny_import_pending(jsonb)',
    'public.bunny_import_status(jsonb)', 'public.bunny_config_get(jsonb)', 'public.bunny_config_save(jsonb)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  -- părintele logat (prin video-token, cu tokenul lui); anon nu
  execute 'revoke all on function public.portal_lesson_video(jsonb) from public, anon, authenticated';
  execute 'grant execute on function public.portal_lesson_video(jsonb) to authenticated, service_role';
end $$;
