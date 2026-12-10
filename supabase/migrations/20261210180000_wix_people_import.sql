-- Importul oamenilor din Wix (membri, contacte, abonamente, încasări, formulare, programul online): doar SCHEMA.
-- Datele NU sunt în acest fișier: se încarcă separat, cu un SQL generat din exportul Wix (rulat de admin).
-- Aditivă și idempotentă: se poate rula de mai multe ori (if not exists, drop policy if exists).
-- Jurnalul wix_import_ids face reimportul sigur: ce a fost importat o dată și apoi șters în CRM nu revine.
-- Compatibilă cu migrarea portalului (20261210150000), înainte sau după ea: nu redefinește funcții și nu atinge
-- politicile existente; lesson_progress rămâne al portalului (aici e doar copia progresului din Wix).
--
-- CRM-ul (index.html) salvează doar coloanele pe care le cunoaște (upsert cu coloanele din TABLES), deci coloanele
-- noi de mai jos (toate opționale) nu sunt citite și nu sunt suprascrise de CRM. Tabelele noi nu sunt în CRM încă;
-- le citesc doar adminii (RLS: is_crm_admin()).

-- ---------- members: de unde vine familia (Wix) ----------
alter table public.members add column if not exists wix_member_id      text;         -- Wix member id
alter table public.members add column if not exists wix_contact_id     text;         -- Wix contact id
alter table public.members add column if not exists email_subscription text;         -- marketing prin email: SUBSCRIBED | UNSUBSCRIBED | NOT_SET | ...
alter table public.members add column if not exists wix_last_login     timestamptz;  -- ultima logare pe site-ul Wix
-- valorile scrise de import (plan, expires, custom_price, notes, parent, email, phone): la reimport, un câmp se
-- actualizează din Wix doar dacă e încă egal cu ce a scris importul (adică nu l-a schimbat nimeni în CRM) sau e gol
alter table public.members add column if not exists wix_imported       jsonb;
create unique index if not exists members_wix_member_id_key  on public.members (wix_member_id)  where wix_member_id  is not null;
create unique index if not exists members_wix_contact_id_key on public.members (wix_contact_id) where wix_contact_id is not null;

comment on column public.members.wix_member_id is 'Wix: id-ul membrului (import); null la familiile adăugate din CRM';
comment on column public.members.email_subscription is 'Wix: acordul pentru emailuri de marketing (SUBSCRIBED / UNSUBSCRIBED / NOT_SET)';
comment on column public.members.wix_imported is 'Wix: valorile scrise de ultimul import; reimportul nu suprascrie ce s-a schimbat în CRM';

-- ---------- payments: comanda Wix din care vine încasarea ----------
alter table public.payments add column if not exists wix_order_id      text;   -- Wix eCom order id
alter table public.payments add column if not exists wix_order_number  text;   -- numărul comenzii (ex. 10058)
alter table public.payments add column if not exists wix_cycle         int;    -- luna de abonament plătită (1, 2, ...)
alter table public.payments add column if not exists wix_plan_order_id text;   -- wix_plan_orders.id (abonamentul din care face parte)
create unique index if not exists payments_wix_order_id_key on public.payments (wix_order_id) where wix_order_id is not null;

comment on column public.payments.wix_order_id is 'Wix: id-ul comenzii eCom (import); null la încasările adăugate din CRM';

-- ---------- toate contactele Wix (inclusiv cele care nu sunt membri) ----------
create table if not exists public.wix_contacts (
  id                    text primary key,              -- Wix contact id
  member_id             text,                          -- members.id (FK on delete set null, mai jos)
  wix_member_id         text,
  first_name            text not null default '',
  last_name             text not null default '',
  email                 text not null default '',      -- lower(trim)
  phone                 text not null default '',
  phones                jsonb not null default '[]'::jsonb,   -- toate telefoanele
  addresses             jsonb not null default '[]'::jsonb,   -- adresele (tag, addressLine, city, subdivision, postalCode, country)
  source_type           text,                          -- WIX_SITE_MEMBERS | WIX_FORMS | WIX_STORES | WIX_APP
  email_subscription    text,
  email_deliverability  text,
  locale                text,
  created_at            timestamptz,
  last_activity_at      timestamptz,
  imported_at           timestamptz not null default now()
);
create index if not exists wix_contacts_member_id_idx on public.wix_contacts (member_id);

-- ---------- istoricul abonamentelor Wix (Pricing Plans) ----------
create table if not exists public.wix_plan_orders (
  id                  text primary key,                -- Wix plan order id
  member_id           text,                            -- members.id
  wix_member_id       text,
  subscription_id     text,
  plan_id             text,                            -- offers.id
  plan_name           text,                            -- numele de la cumpărare (Club Poveste / STANDARD / ...)
  crm_plan            text,                            -- standard | family | materiale
  status              text,                            -- ACTIVE | PAUSED | CANCELED | DRAFT | ENDED | PENDING
  last_payment_status text,
  auto_renew_canceled boolean,
  start_date          timestamptz,
  end_date            timestamptz,
  cycle_index         int,
  cycle_start         timestamptz,
  cycle_end           timestamptz,
  paused_at           timestamptz,
  paused_days_left    int,                             -- zile plătite rămase la data pauzei
  cancel_cause        text,                            -- OWNER_ACTION | MEMBER_ACTION | PAYMENT_FAILURE
  cancel_effective    text,
  price_list          numeric(10,2),                   -- prețul lunar de listă al comenzii
  price_total         numeric(10,2),                   -- după reducere
  paid_orders         int,                             -- câte comenzi eCom plătite are abonamentul
  paid_total          numeric(10,2),                   -- suma lor
  created_at          timestamptz,
  imported_at         timestamptz not null default now()
);
create index if not exists wix_plan_orders_member_id_idx on public.wix_plan_orders (member_id);

-- ---------- mesajele din formularele site-ului ----------
create table if not exists public.form_messages (
  id           text primary key default gen_random_uuid()::text,  -- la import: Wix submission id
  form_id      text,
  form_name    text,
  contact_id   text,                                   -- wix_contacts.id
  member_id    text,                                   -- members.id, dacă expeditorul e membru
  first_name   text not null default '',
  last_name    text not null default '',
  email        text not null default '',
  phone        text not null default '',
  message      text not null default '',
  status       text not null default 'nou' check (status in ('nou', 'citit', 'rezolvat')),
  submitted_at timestamptz,
  source       text not null default 'wix',
  imported_at  timestamptz not null default now()
);

-- ---------- înscrierile la programul online Wix ----------
create table if not exists public.program_enrollments (
  id                text primary key,                  -- Wix participant id
  member_id         text,                              -- members.id
  wix_member_id     text,
  program_id        text,                              -- program_sections.program_id
  enrollment_status text,                              -- JOINED | SUSPENDED | REMOVED | LEFT
  progress_status   text,                              -- NOT_STARTED | IN_PROGRESS | ...
  start_date        date,
  pricing_type      text,                              -- PAID_PLAN | FREE | ...
  paid_plan_id      text,
  steps_completed   int not null default 0,
  last_activity_at  timestamptz,
  created_at        timestamptz,
  imported_at       timestamptz not null default now()
);
create index if not exists program_enrollments_member_id_idx on public.program_enrollments (member_id);

-- ---------- progresul din Wix (pașii terminați); portalul are lesson_progress, care se completează din acesta ----------
create table if not exists public.wix_lesson_progress (
  id             text primary key,                     -- Wix resolved step id
  participant_id text not null,                        -- program_enrollments.id
  member_id      text,                                 -- members.id
  wix_member_id  text,
  lesson_id      text not null,                        -- program_lessons.id (= id-ul pasului din Wix)
  status         text,
  completed_at   timestamptz,
  imported_at    timestamptz not null default now()
);
create index if not exists wix_lesson_progress_member_id_idx on public.wix_lesson_progress (member_id);

-- ---------- jurnalul importului: ce id-uri Wix au fost importate vreodată ----------
-- Reimportul NU recreează ce a șters Romina în CRM (o familie, o încasare) și nici progresul pe care un părinte
-- l-a debifat în portal: un id Wix aflat aici nu se mai inserează a doua oară. Conține doar id-uri.
-- Nu e citit de CRM sau de portal: RLS activ fără nicio politică și fără drepturi pentru anon/authenticated
-- (doar proprietarul tabelului și service_role, adică importul rulat din SQL).
create table if not exists public.wix_import_ids (
  kind        text not null check (kind in ('member', 'payment', 'lesson')),
  wix_id      text not null,                           -- Wix member id / eCom order id / resolved step id
  crm_id      text,                                    -- members.id / payments.id / members.id (la lecții)
  first_seen  timestamptz not null default now(),
  primary key (kind, wix_id)
);
alter table public.wix_import_ids enable row level security;
revoke all on public.wix_import_ids from public, anon, authenticated;
grant all on public.wix_import_ids to service_role;

-- ---------- legătura cu familia: la ștergerea familiei din CRM, rândurile rămân, dar fără familie ----------
do $$
declare t text;
begin
  foreach t in array array['wix_contacts', 'wix_plan_orders', 'form_messages', 'program_enrollments', 'wix_lesson_progress']
  loop
    if not exists (select 1 from pg_constraint where conrelid = format('public.%I', t)::regclass and conname = t || '_member_id_fkey') then
      execute format('update public.%I x set member_id = null where member_id is not null
                        and not exists (select 1 from public.members m where m.id = x.member_id)', t);
      execute format('alter table public.%I add constraint %I foreign key (member_id) references public.members (id) on delete set null',
                     t, t || '_member_id_fkey');
    end if;
  end loop;
end $$;
create index if not exists form_messages_member_id_idx on public.form_messages (member_id);

-- ---------- securitate: doar adminii CRM ----------
do $$
declare t text;
begin
  foreach t in array array['wix_contacts', 'wix_plan_orders', 'form_messages', 'program_enrollments', 'wix_lesson_progress']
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
