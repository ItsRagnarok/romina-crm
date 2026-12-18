-- Trimiterea accesului în portal pe email (funcția send-access + CRM → Mesaje → Acces în portal).
--   * access_emails: jurnalul trimiterilor. Scrie doar funcția (service_role); adminii CRM doar citesc.
--   * crm_access_overview(): pentru CRM, pe fiecare familie: are cont de portal? a intrat vreodată? când i s-a trimis
--     ultima dată accesul? Doar pentru adminii CRM (verificat în funcție; altfel eroare).
-- Nu atinge datele existente. Se aplică din Supabase → SQL Editor (sau supabase db push).

create table if not exists public.access_emails (
  id          bigint generated always as identity primary key,
  member_id   text not null,                     -- fără FK: istoricul rămâne și dacă familia e ștearsă
  email       text not null,
  segment     text not null check (segment in ('activ', 'expirat', 'fara_abonament')),
  status      text not null check (status in ('sent', 'failed')),
  error       text not null default '',
  provider_id text,                              -- Message-ID-ul emailului trimis
  sent_at     timestamptz not null default now(),
  sent_by     text not null default ''           -- emailul adminului care a trimis
);
create index if not exists access_emails_member_idx on public.access_emails (member_id, sent_at desc);

alter table public.access_emails enable row level security;
drop policy if exists "admin read" on public.access_emails;
create policy "admin read" on public.access_emails for select to authenticated
  using ((select public.is_crm_admin()));
revoke all on public.access_emails from public, anon, authenticated;
grant select on public.access_emails to authenticated;
grant all on public.access_emails to service_role;

-- o linie pe familie: { member_id, has_account, last_sign_in_at, last_sent_at, last_status, sends }
create or replace function public.crm_access_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not coalesce(public.is_crm_admin(), false) then
    raise exception 'Doar administratorii CRM pot vedea accesul în portal.' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'member_id',       m.id,
             'has_account',     u.id is not null,
             'last_sign_in_at', u.last_sign_in_at,
             'last_sent_at',    s.last_sent_at,
             'last_status',     s.last_status,
             'sends',           coalesce(s.sends, 0)) order by m.id)
      from public.members m
      left join lateral (
        select x.id, x.last_sign_in_at from auth.users x
         where lower(trim(x.email)) = lower(trim(m.email)) and trim(m.email) <> ''
           and x.raw_app_meta_data ->> 'portal' = 'parinte'
           and x.raw_app_meta_data ->> 'member_id' = m.id
         order by x.created_at limit 1) u on true
      left join lateral (
        select max(a.sent_at) filter (where a.status = 'sent') as last_sent_at,
               (array_agg(a.status order by a.sent_at desc))[1] as last_status,
               count(*) filter (where a.status = 'sent') as sends
          from public.access_emails a where a.member_id = m.id) s on true), '[]'::jsonb);
end;
$$;
revoke all on function public.crm_access_overview() from public, anon;
grant execute on function public.crm_access_overview() to authenticated, service_role;
