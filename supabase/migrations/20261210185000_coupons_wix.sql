-- Cupoanele (codurile de reducere): doar SCHEMA, fără date.
-- De ce e nevoie de un tabel nou: până acum CRM-ul ținea cupoanele doar în cod (constanta COUPONS din index.html),
-- iar în baza de date exista numai codul folosit la o încasare (payments.coupon_code / discount / list_price).
-- Nu exista niciun loc pentru tipul și valoarea reducerii, abonamentele/produsele la care se aplică, perioada de
-- valabilitate, limita de utilizări, de câte ori a fost folosit și dacă e activ. offers nu poate ține cupoane
-- (kind e doar 'plan' | 'ebook').
-- Datele (cupoanele de pe Wix) se încarcă separat, cu un SQL generat din exportul Wix (rulat de admin).
-- Aditivă și idempotentă: se poate rula de mai multe ori (if not exists, drop policy if exists).
-- CRM-ul (index.html) nu citește încă tabelul: îl citesc doar adminii (RLS: is_crm_admin()).

create table if not exists public.coupons (
  id                 text primary key default gen_random_uuid()::text,  -- la import: Wix coupon id
  code               text not null,                     -- MAJUSCULE, fără spații la capete (ca payments.coupon_code)
  name               text not null default '',
  discount_type      text not null default 'percent',   -- percent | fixed
  value              numeric(10,2) not null,            -- percent: 0–100 (%); fixed: lei scăzuți din preț
  scope              text not null default 'all',       -- all | plans (abonamente) | products (ebook-uri)
  plans              text[] not null default '{}',      -- abonamentele CRM (standard | family | materiale); gol = toate din scope
  offer_ids          text[] not null default '{}',      -- offers.id (fără FK); gol = toate din scope
  starts_at          timestamptz,                       -- null = de oricând
  expires_at         timestamptz,                       -- null = nu expiră
  usage_limit        int,                               -- câte utilizări în total; null = nelimitat
  limit_per_customer int,                               -- câte utilizări pe familie; null = nelimitat
  times_used         int not null default 0,            -- de câte ori a fost folosit (la import: numărul de pe Wix)
  discounted_cycles  int,                               -- abonamente: câte luni au reducere; null = toate lunile
  active             boolean not null default true,     -- activat / dezactivat de admin (expirarea se vede din expires_at)
  notes              text not null default '',          -- ce nu are coloană (detalii Wix)
  wix_id             text,                              -- Wix coupon id; null la cupoanele create în CRM
  source             text not null default 'crm',       -- crm | wix
  created_at         timestamptz not null default now(),
  imported_at        timestamptz,
  constraint coupons_code_format     check (code <> '' and code = upper(btrim(code))),
  constraint coupons_discount_type   check (discount_type in ('percent', 'fixed')),
  constraint coupons_value_range     check (value >= 0 and (discount_type <> 'percent' or value <= 100)),
  constraint coupons_scope           check (scope in ('all', 'plans', 'products')),
  constraint coupons_plans_valid     check (plans <@ array['standard', 'family', 'materiale', 'trial']::text[]),
  constraint coupons_dates           check (starts_at is null or expires_at is null or starts_at <= expires_at),
  constraint coupons_usage_limit     check (usage_limit is null or usage_limit > 0),
  constraint coupons_limit_per_cust  check (limit_per_customer is null or limit_per_customer > 0),
  constraint coupons_times_used      check (times_used >= 0),
  constraint coupons_cycles          check (discounted_cycles is null or discounted_cycles > 0),
  constraint coupons_source          check (source in ('crm', 'wix'))
);
create unique index if not exists coupons_code_key   on public.coupons (code);
create unique index if not exists coupons_wix_id_key on public.coupons (wix_id) where wix_id is not null;

comment on table  public.coupons is
  'coduri de reducere (cupoane); payments.coupon_code = coupons.code al cuponului folosit la încasare (fără FK)';
comment on column public.coupons.value is 'percent: procentul (0–100); fixed: suma în lei scăzută din preț';
comment on column public.coupons.scope is 'all = orice; plans = doar abonamente; products = doar ebook-uri (magazinul)';
comment on column public.coupons.times_used is 'de câte ori a fost folosit; la import, numărul de utilizări de pe Wix';
comment on column public.coupons.discounted_cycles is 'abonamente: câte luni au reducere (1 = doar prima lună); null = toate lunile';
comment on column public.coupons.active is 'activat/dezactivat; un cupon activ e valabil doar între starts_at și expires_at';

alter table public.coupons enable row level security;
drop policy if exists "admin full access" on public.coupons;
create policy "admin full access" on public.coupons for all to authenticated
  using ((select public.is_crm_admin())) with check ((select public.is_crm_admin()));
-- ca în 20261210180000: fără drepturi implicite pentru anon (Supabase dă tot, inclusiv TRUNCATE, pe tabelele noi)
revoke all on public.coupons from public, anon, authenticated;
grant select, insert, update, delete on public.coupons to authenticated;
grant all on public.coupons to service_role;
