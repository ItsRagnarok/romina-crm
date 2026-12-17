-- Blogul public (blog.html): articolele importate din Wix devin vizibile pe site-ul nou, fără cont.
-- Aditivă și idempotentă: se poate rula de mai multe ori (create or replace, on conflict, revoke/grant).
--
-- Cum se citesc articolele fără cont: DOAR prin două funcții (SECURITY DEFINER), nu direct din tabele.
--   public_blog_posts()          → lista articolelor publicate (fără textul complet), cele mai noi primele
--   public_blog_post(p_slug)     → un articol publicat (cu HTML-ul lui) + comentariile vizibile, sau null
-- Vizitatorii (anon) NU primesc niciun drept pe tabele: blog_posts și blog_comments rămân citite doar de admini
-- (și blog_posts de părinții din portal, prin politica existentă). Funcțiile întorc doar coloanele de mai jos.
--
-- Comentariile: se arată doar cele cu status 'PUBLISHED' (aceeași regulă ca în CRM: „Ascuns în CRM” = HIDDEN,
-- PENDING = neaprobat pe Wix, DELETED = șters pe Wix; ștergerea din CRM scoate rândul de tot).
-- Un răspuns apare doar sub un comentariu vizibil: dacă adminul ascunde comentariul, se ascund și răspunsurile lui.
-- Din autor se întoarce DOAR prenumele afișat (primul cuvânt din numele de pe Wix, altfel prenumele contactului
-- sau al părintelui), niciodată id-uri, emailuri, member_id / contact_id, like-uri sau notă.
--
-- Pozele: bucketul public „blog” primește copiile pozelor din articole (cover + pozele din text), făcute de
-- funcția blog-images (doar admin, vezi supabase/functions/blog-images). Bucketul nu are politici pentru anon:
-- pozele se citesc doar prin adresa publică (/storage/v1/object/public/blog/...), lista lor nu se poate citi.

-- ---------- lista articolelor ----------
create or replace function public.public_blog_posts()
returns table (
  id           text,
  title        text,
  slug         text,
  excerpt      text,
  cover_url    text,
  categories   text[],
  minutes      int,
  published_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.title, p.slug, p.excerpt, p.cover_url, p.categories, p.minutes, p.published_at
  from public.blog_posts p
  where p.published_at is not null
    and p.published_at <= now()
    and coalesce(btrim(p.slug), '') <> ''
  order by p.published_at desc, p.id
  limit 500
$$;

comment on function public.public_blog_posts() is
  'Blogul public: articolele publicate (fără HTML), cele mai noi primele. Apelabilă de anon; nu dă acces la tabel.';

-- ---------- un articol + comentariile vizibile ----------
create or replace function public.public_blog_post(p_slug text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_slug text := btrim(coalesce(p_slug, ''));
  v_post public.blog_posts%rowtype;
  v_comments jsonb;
  v_newer jsonb;
  v_older jsonb;
begin
  if v_slug = '' or length(v_slug) > 300 then
    return null;
  end if;

  select p.* into v_post
  from public.blog_posts p
  where p.published_at is not null
    and p.published_at <= now()
    and (p.slug = v_slug or p.slug = normalize(v_slug, NFC))
  order by p.published_at desc
  limit 1;
  if not found then
    return null;
  end if;

  -- comentariile vizibile, în arbore: rădăcinile (fără părinte, sau cu un părinte care nu mai există deloc),
  -- apoi răspunsurile, doar sub un comentariu vizibil (cel mult 20 de niveluri, afișate pe un singur nivel)
  with recursive vis as (
    select c.id, c.wix_id, c.parent_wix_id, c.created_at,
           left(btrim(c.message), 4000) as message,
           coalesce(
             nullif(split_part(btrim(c.author_name), ' ', 1), ''),
             nullif(split_part(btrim(k.first_name), ' ', 1), ''),
             nullif(split_part(btrim(m.parent), ' ', 1), ''),
             'Cititor'
           ) as author
    from public.blog_comments c
    left join public.wix_contacts k on k.id = c.contact_id
    left join public.members m on m.id = c.member_id
    where c.post_id = v_post.id
      and c.status = 'PUBLISHED'
      and btrim(coalesce(c.message, '')) <> ''
  ),
  tree as (
    select v.id, v.wix_id, v.id as root_id, 0 as depth
    from vis v
    where v.parent_wix_id is null
       or not exists (select 1 from public.blog_comments x where x.wix_id = v.parent_wix_id)
    union all
    select v.id, v.wix_id, t.root_id, t.depth + 1
    from vis v
    join tree t on v.parent_wix_id is not null and v.parent_wix_id = t.wix_id
    where t.depth < 20
  ),
  roots as (
    select v.*, (
      select coalesce(jsonb_agg(jsonb_build_object('author', r.author, 'message', r.message, 'created_at', r.created_at)
                                order by r.created_at nulls last, r.id), '[]'::jsonb)
      from tree t2 join vis r on r.id = t2.id
      where t2.root_id = v.id and t2.depth > 0
    ) as replies
    from vis v
    join tree t on t.id = v.id and t.depth = 0
  )
  select coalesce(jsonb_agg(jsonb_build_object('author', author, 'message', message, 'created_at', created_at, 'replies', replies)
                            order by created_at nulls last, id), '[]'::jsonb)
  into v_comments
  from roots;

  -- articolul mai nou / mai vechi (pentru navigarea de la final)
  select jsonb_build_object('slug', p.slug, 'title', p.title) into v_newer
  from public.blog_posts p
  where p.published_at is not null and p.published_at <= now() and coalesce(btrim(p.slug), '') <> ''
    and (p.published_at, p.id) > (v_post.published_at, v_post.id)
  order by p.published_at asc, p.id asc
  limit 1;
  select jsonb_build_object('slug', p.slug, 'title', p.title) into v_older
  from public.blog_posts p
  where p.published_at is not null and p.published_at <= now() and coalesce(btrim(p.slug), '') <> ''
    and (p.published_at, p.id) < (v_post.published_at, v_post.id)
  order by p.published_at desc, p.id desc
  limit 1;

  return jsonb_build_object(
    'id', v_post.id,
    'title', v_post.title,
    'slug', v_post.slug,
    'excerpt', v_post.excerpt,
    'html', v_post.html,
    'cover_url', v_post.cover_url,
    'categories', to_jsonb(v_post.categories),
    'tags', to_jsonb(v_post.tags),
    'minutes', v_post.minutes,
    'published_at', v_post.published_at,
    'comments', v_comments,
    'newer', v_newer,
    'older', v_older
  );
end;
$$;

comment on function public.public_blog_post(text) is
  'Blogul public: un articol publicat după slug, cu comentariile PUBLISHED (doar prenume, text, dată). Apelabilă de anon.';

-- ---------- drepturi: doar execuție pe funcții; nimic pe tabele pentru anon ----------
revoke all on function public.public_blog_posts() from public;
revoke all on function public.public_blog_post(text) from public;
grant execute on function public.public_blog_posts() to anon, authenticated, service_role;
grant execute on function public.public_blog_post(text) to anon, authenticated, service_role;

-- Supabase dă implicit drepturi pe tabelele noi și rolului anon (RLS le blochează oricum, dar TRUNCATE nu trece
-- prin RLS). Vizitatorii citesc blogul doar prin funcțiile de mai sus, deci anon nu are nevoie de nimic pe tabele.
revoke all on public.blog_posts from anon;
revoke all on public.blog_comments from anon;

-- ---------- bucketul public pentru pozele blogului ----------
insert into storage.buckets (id, name, public)
values ('blog', 'blog', true)
on conflict (id) do update set public = true;

-- limitele (doar dacă există coloanele, ca în Supabase): poze de cel mult 15 MB, doar imagini
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'storage' and table_name = 'buckets' and column_name = 'file_size_limit')
     and exists (select 1 from information_schema.columns
             where table_schema = 'storage' and table_name = 'buckets' and column_name = 'allowed_mime_types') then
    execute $q$
      update storage.buckets
         set file_size_limit = 15728640,
             allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp', 'image/gif']
       where id = 'blog'
    $q$;
  end if;
end $$;
