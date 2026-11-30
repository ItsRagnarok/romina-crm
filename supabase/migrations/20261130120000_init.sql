-- CRM · Părinți și copii de 10 — schema inițială.
-- Rulează o singură dată: Supabase → SQL Editor → lipește tot fișierul → Run.
--
-- Accesul: doar conturile ale căror emailuri sunt în tabelul crm_admins
-- pot citi și modifica datele. După rulare, adaugă emailul Rominei:
--   insert into public.crm_admins (email) values ('emailul.rominei@exemplu.ro');
-- Excepție: formularele de pe site pot ADĂUGA (nu și citi) rezervări la
-- sesiunea gratuită și înscrieri la mastermind.

-- ---------- acces ----------
create table public.crm_admins (
  email text primary key check (email = lower(email))
);

create or replace function public.is_crm_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.crm_admins a
    where a.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

-- ---------- tabele ----------
-- id-urile sunt text, generate de aplicație (sau automat, pentru formularele de pe site).
create table public.members (
  id       text primary key default gen_random_uuid()::text,
  parent   text not null,
  email    text not null default '',
  phone    text not null default '',
  child    text not null,
  age      int,
  group_no int,                         -- 1: 4–6 ani, 2: 7–10 ani, 3: 11–14 ani
  plan     text not null default 'none', -- materiale | live | program | trial | none
  expires  date,                        -- acces până la
  program  text not null default '',    -- emo | pers | stima
  source   text not null default '',
  notes    text not null default '',
  created  date not null default current_date
);

create table public.payments (
  id        text primary key default gen_random_uuid()::text,
  member_id text,                       -- fără FK: încasarea rămâne și dacă membrul e șters
  amount    numeric(10,2) not null,
  date      date not null default current_date,
  plan      text not null default '',
  method    text not null default ''
);
create index payments_member_id_idx on public.payments (member_id);

create table public.sessions (
  id       text primary key default gen_random_uuid()::text,
  title    text not null,
  start_at text not null,               -- 'YYYY-MM-DDTHH:MM', ora locală
  group_no text not null default 'toate', -- 'toate' | '1' | '2' | '3'
  type     text not null default 'live', -- gratuită | live | program
  zoom     text not null default '',
  reminded boolean not null default false
);

create table public.bookings (
  id      text primary key default gen_random_uuid()::text,
  parent  text not null,
  contact text not null default '',
  child   text not null,
  age     int,
  slot    text not null,                -- 'YYYY-MM-DDTHH:MM', aceeași valoare ca sessions.start_at
  status  text not null default 'nou',  -- nou | confirmat | a venit | convertit | anulat
  created date not null default current_date
);

create table public.mastermind_interest (
  id      text primary key default gen_random_uuid()::text,
  name    text not null,
  email   text not null default '',
  note    text not null default '',
  created date not null default current_date
);

create table public.campaigns (
  id     text primary key default gen_random_uuid()::text,
  child  text not null,
  story  text not null default '',
  goal   numeric(10,2) not null check (goal <= 1000),
  closed boolean not null default false
);

create table public.donations (
  id          text primary key default gen_random_uuid()::text,
  campaign_id text not null,
  donor       text not null default 'Anonim',
  amount      numeric(10,2) not null,
  date        date not null default current_date
);
create index donations_campaign_id_idx on public.donations (campaign_id);

-- plan de conținut: un rând = material creat ('m1|3|0' = modul 1, tema 4, Povești)
create table public.content_items (
  id text primary key
);

create table public.programs (
  id    text primary key,               -- emo | pers | stima
  guide boolean not null default false  -- ghid + fișe trimise participanților
);
insert into public.programs (id) values ('emo'), ('pers'), ('stima');

create table public.activity (
  id   text primary key default gen_random_uuid()::text,
  t    bigint not null,                 -- milisecunde (Date.now())
  text text not null
);

-- ---------- securitate (Row Level Security) ----------
alter table public.crm_admins          enable row level security; -- fără politici: se editează doar din SQL Editor
alter table public.members             enable row level security;
alter table public.payments            enable row level security;
alter table public.sessions            enable row level security;
alter table public.bookings            enable row level security;
alter table public.mastermind_interest enable row level security;
alter table public.campaigns           enable row level security;
alter table public.donations           enable row level security;
alter table public.content_items       enable row level security;
alter table public.programs            enable row level security;
alter table public.activity            enable row level security;

do $$
declare t text;
begin
  foreach t in array array['members','payments','sessions','bookings','mastermind_interest',
                           'campaigns','donations','content_items','programs','activity']
  loop
    execute format(
      'create policy "admin full access" on public.%I for all to authenticated
         using ((select public.is_crm_admin())) with check ((select public.is_crm_admin()))', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- formularele publice de pe site: pot doar adăuga, nu pot citi
create policy "site form: new booking" on public.bookings
  for insert to anon with check (status = 'nou');
create policy "site form: mastermind interest" on public.mastermind_interest
  for insert to anon with check (true);
grant insert on public.bookings, public.mastermind_interest to anon;
