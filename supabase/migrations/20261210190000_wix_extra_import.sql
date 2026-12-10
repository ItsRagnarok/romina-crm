-- Importul suplimentar din Wix: comentariile de pe blog. Doar SCHEMA.
-- Datele NU sunt în acest fișier: se încarcă separat, cu un SQL generat din exportul Wix (rulat de admin).
-- Aditivă și idempotentă: se poate rula de mai multe ori (if not exists, drop policy if exists).
-- Compatibilă cu 20261210180000_wix_people_import.sql: aceeași funcție is_crm_admin() și aceeași politică.
--
-- Facturile Wix și conversațiile din Wix Inbox NU au tabele aici: API-ul Wix nu le-a dat (facturile sunt încă în
-- serviciul vechi, accesibil doar prin Velo; Inbox nu are o metodă care să listeze conversațiile).

-- ---------- comentariile de pe blog (Wix Blog / Wix Comments) ----------
create table if not exists public.blog_comments (
  id            text primary key default gen_random_uuid()::text,
  wix_id        text,                                   -- Wix comment id (null la comentariile adăugate din CRM)
  post_id       text,                                   -- blog_posts.id (FK on delete set null, mai jos)
  wix_post_ref  text,                                   -- id-ul intern Wix al articolului (contextId din Comments)
  parent_wix_id text,                                   -- comentariul la care răspunde (Wix comment id), null la cele de prim nivel
  member_id     text,                                   -- members.id, dacă autorul e membru
  contact_id    text,                                   -- wix_contacts.id, dacă autorul e contact
  wix_member_id text,
  author_name   text not null default '',               -- numele afișat de Wix (la vizitatori)
  message       text not null default '',               -- textul simplu al comentariului
  content       jsonb,                                  -- conținutul complet (rich content Wix)
  rating        int check (rating is null or rating between 1 and 5),
  likes         int not null default 0,                 -- reacțiile (like) primite
  reply_count   int not null default 0,
  status        text,                                   -- PUBLISHED | PENDING | HIDDEN | DELETED
  created_at    timestamptz,
  updated_at    timestamptz,
  source        text not null default 'wix',
  imported_at   timestamptz not null default now()
);
create unique index if not exists blog_comments_wix_id_key on public.blog_comments (wix_id);
create index if not exists blog_comments_post_id_idx on public.blog_comments (post_id);
create index if not exists blog_comments_member_id_idx on public.blog_comments (member_id);

comment on table public.blog_comments is 'Comentariile de pe blog (import din Wix Comments, app Wix Blog); le citesc doar adminii CRM';
comment on column public.blog_comments.wix_id is 'Wix: id-ul comentariului (import); null la comentariile adăugate din CRM';

-- ---------- legăturile: la ștergerea articolului sau a familiei, comentariul rămâne, fără legătură ----------
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.blog_comments'::regclass and conname = 'blog_comments_post_id_fkey') then
    update public.blog_comments c set post_id = null where post_id is not null
      and not exists (select 1 from public.blog_posts p where p.id = c.post_id);
    alter table public.blog_comments add constraint blog_comments_post_id_fkey
      foreign key (post_id) references public.blog_posts (id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.blog_comments'::regclass and conname = 'blog_comments_member_id_fkey') then
    update public.blog_comments c set member_id = null where member_id is not null
      and not exists (select 1 from public.members m where m.id = c.member_id);
    alter table public.blog_comments add constraint blog_comments_member_id_fkey
      foreign key (member_id) references public.members (id) on delete set null;
  end if;
end $$;

-- ---------- securitate: doar adminii CRM ----------
do $$
declare t text;
begin
  foreach t in array array['blog_comments']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "admin full access" on public.%I', t);
    execute format('create policy "admin full access" on public.%I for all to authenticated
                      using ((select public.is_crm_admin())) with check ((select public.is_crm_admin()))', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
