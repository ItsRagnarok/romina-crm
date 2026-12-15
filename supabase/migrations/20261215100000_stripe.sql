-- Plăți online cu Stripe (înlocuiesc plățile prin Wix): doar SCHEMA și funcțiile folosite de edge functions.
-- Rulează după 20261210190000_wix_extra_import.sql. E ADITIVĂ și se poate rula de mai multe ori (if not exists,
-- create or replace, drop policy if exists). Nu depinde de migrarea portalului (20261210150000) și nu o atinge:
-- funcționează aplicată înainte sau după ea.
--
-- Pe scurt (detalii în docs/stripe.md):
--   * offers.stripe_product_id / stripe_price_id: legătura ofertei cu produsul și prețul din Stripe
--     (le scrie funcția stripe-sync-products, nimeni nu copiază id-uri de mână).
--   * members.stripe_customer_id: clientul Stripe al familiei (pentru „Gestionează abonamentul”).
--   * payments.stripe_*: id-urile Stripe ale încasării, UNICE, deci o încasare nu poate fi scrisă de două ori
--     (Stripe trimite același eveniment de mai multe ori; webhook-ul și pagina de succes pot scrie amândouă).
--   * stripe_events: jurnalul evenimentelor primite prin webhook (idempotență + erorile, pentru reîncercări).
--   * stripe_subscriptions: starea abonamentelor din Stripe (activ, restant, anulat, până când e plătit).
--   * Funcțiile stripe_* sunt SECURITY DEFINER și pot fi apelate DOAR cu cheia service_role (edge functions);
--     anon și authenticated nu le pot executa. Tabelele noi: RLS activ, citire/scriere doar pentru adminii CRM.
--
-- Banii vin întotdeauna din Stripe (sumele din evenimente / sesiunile verificate cu Stripe), niciodată din browser.

-- ---------- coloane noi ----------
alter table public.offers add column if not exists stripe_product_id text;   -- prod_...
alter table public.offers add column if not exists stripe_price_id   text;   -- price_... (prețul activ, în RON)
alter table public.offers add column if not exists stripe_synced_at  timestamptz;
create unique index if not exists offers_stripe_price_id_key on public.offers (stripe_price_id) where stripe_price_id is not null;
comment on column public.offers.stripe_price_id is
  'Stripe: prețul folosit la plata online (scris de stripe-sync-products); null = oferta nu se poate cumpăra online';

alter table public.members add column if not exists stripe_customer_id text; -- cus_...
create unique index if not exists members_stripe_customer_id_key on public.members (stripe_customer_id) where stripe_customer_id is not null;
comment on column public.members.stripe_customer_id is 'Stripe: clientul familiei (setat de webhook la prima plată online)';

alter table public.payments add column if not exists source                     text;   -- 'stripe' la plățile online; null = CRM / import
alter table public.payments add column if not exists stripe_checkout_session_id text;   -- cs_... (ebook-uri)
alter table public.payments add column if not exists stripe_invoice_id          text;   -- in_... (abonamente: fiecare lună)
alter table public.payments add column if not exists stripe_payment_intent_id   text;   -- pi_...
alter table public.payments add column if not exists stripe_subscription_id     text;   -- sub_...
alter table public.payments add column if not exists refunded_amount            numeric(10,2) not null default 0;
alter table public.payments add column if not exists refunded_at                timestamptz;
alter table public.payments add column if not exists download_count             int not null default 0;  -- ebook: descărcări din pagina de succes
alter table public.payments add column if not exists last_download_at           timestamptz;
create unique index if not exists payments_stripe_session_key on public.payments (stripe_checkout_session_id) where stripe_checkout_session_id is not null;
create unique index if not exists payments_stripe_invoice_key on public.payments (stripe_invoice_id)          where stripe_invoice_id is not null;
create unique index if not exists payments_stripe_pi_key      on public.payments (stripe_payment_intent_id)   where stripe_payment_intent_id is not null;
create index if not exists payments_stripe_subscription_idx   on public.payments (stripe_subscription_id)     where stripe_subscription_id is not null;
alter table public.payments drop constraint if exists payments_refunded_amount_check;
alter table public.payments add constraint payments_refunded_amount_check check (refunded_amount >= 0);
comment on column public.payments.source is 'stripe = plată online prin Stripe; null = adăugată în CRM sau importată din Wix';
comment on column public.payments.refunded_amount is 'Stripe: suma rambursată (lei); amount rămâne suma încasată inițial';

-- fișierul PDF al unui ebook (aceeași coloană ca în migrarea portalului; if not exists = compatibile în orice ordine)
alter table public.media_files add column if not exists offer_id text;
create index if not exists media_files_offer_id_idx on public.media_files (offer_id);

-- ---------- jurnalul evenimentelor Stripe (webhook) ----------
create table if not exists public.stripe_events (
  id           text primary key,                  -- evt_... (id-ul Stripe: aceeași livrare de două ori = același rând)
  type         text not null,
  livemode     boolean not null default false,
  created_at   timestamptz,                       -- când a creat Stripe evenimentul
  received_at  timestamptz not null default now(),
  processed_at timestamptz,                       -- null = neprocesat (în lucru sau eroare: Stripe reîncearcă)
  attempts     int not null default 1,
  error        text                               -- ultima eroare (fără date de card; Stripe nu le trimite)
);
create index if not exists stripe_events_unprocessed_idx on public.stripe_events (received_at) where processed_at is null;

-- ---------- abonamentele din Stripe ----------
create table if not exists public.stripe_subscriptions (
  id                     text primary key default gen_random_uuid()::text,
  stripe_subscription_id text not null,           -- sub_...
  stripe_customer_id     text,
  member_id              text references public.members (id) on delete set null,
  offer_id               text,                    -- offers.id (fără FK, ca la payments)
  plan                   text,                    -- standard | family | materiale (offers.crm_plan)
  stripe_price_id        text,
  status                 text not null,           -- active | trialing | past_due | unpaid | canceled | incomplete | incomplete_expired | paused
  current_period_end     timestamptz,             -- plătit până la
  cancel_at_period_end   boolean not null default false,
  canceled_at            timestamptz,
  ended_at               timestamptz,
  last_event_at          timestamptz,             -- momentul evenimentului Stripe aplicat ultima dată (ordinea contează)
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create unique index if not exists stripe_subscriptions_sub_key on public.stripe_subscriptions (stripe_subscription_id);
create index if not exists stripe_subscriptions_member_idx on public.stripe_subscriptions (member_id);
create index if not exists stripe_subscriptions_customer_idx on public.stripe_subscriptions (stripe_customer_id);

-- ---------- securitate: tabelele noi doar pentru adminii CRM ----------
do $$
declare t text;
begin
  foreach t in array array['stripe_events', 'stripe_subscriptions']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "admin full access" on public.%I', t);
    execute format('create policy "admin full access" on public.%I for all to authenticated
                      using ((select public.is_crm_admin())) with check ((select public.is_crm_admin()))', t);
    -- Supabase dă implicit tot (inclusiv TRUNCATE) lui anon / authenticated pe tabelele noi
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

-- ======================================================================================================
-- Funcțiile pentru edge functions (doar service_role). Toate primesc un jsonb și întorc un jsonb.
-- ======================================================================================================

-- data de azi / a unui moment, ora României (baza rulează în UTC)
create or replace function public.stripe_ro_date(p_epoch bigint)
returns date
language sql
stable
set search_path = ''
as $$
  select (to_timestamp(p_epoch) at time zone 'Europe/Bucharest')::date;
$$;

-- jurnalul CRM-ului (tabelul activity, ca în index.html: t = milisecunde)
create or replace function public.stripe_log(p_text text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.activity (id, t, text)
  values (gen_random_uuid()::text, (extract(epoch from clock_timestamp()) * 1000)::bigint, left(p_text, 500));
$$;

-- oferta după prețul Stripe (sursa de adevăr) sau, dacă prețul nu mai e în offers, după id-ul din metadata
create or replace function public.stripe_find_offer(p_price_id text, p_offer_id text)
returns public.offers
language sql
stable
security definer
set search_path = ''
as $$
  select o.* from public.offers o
   where o.id = coalesce((select o2.id from public.offers o2 where o2.stripe_price_id = nullif(p_price_id, '')), nullif(p_offer_id, ''))
   limit 1;
$$;

-- familia pentru o plată: 1) member_id pus de server în metadata (părinte logat în portal), 2) clientul Stripe,
-- 3) emailul (lower/trim). p_create = true: dacă nu există, se creează (abonamente). Leagă clientul Stripe de familie.
-- Întoarce { member_id, created } (member_id null = nu există și nu s-a creat).
create or replace function public.stripe_resolve_member(p jsonb, p_create boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hint     text := nullif(btrim(coalesce(p ->> 'member_id', '')), '');
  v_customer text := nullif(btrim(coalesce(p ->> 'customer_id', '')), '');
  v_email    text := lower(btrim(coalesce(p ->> 'email', '')));
  v_name     text := btrim(coalesce(p ->> 'name', ''));
  v_member   text;
  v_created  boolean := false;
begin
  -- invoice.paid și checkout.session.completed sosesc aproape simultan: fără lacăt, ambele ar crea câte o familie
  if v_email <> '' or v_customer is not null then
    perform pg_advisory_xact_lock(hashtext('stripe-member:' || coalesce(nullif(v_email, ''), v_customer)));
  end if;
  if v_hint is not null then
    select m.id into v_member from public.members m where m.id = v_hint;
  end if;
  if v_member is null and v_customer is not null then
    select m.id into v_member from public.members m where m.stripe_customer_id = v_customer;
  end if;
  if v_member is null and v_email <> '' then
    -- mai multe familii cu același email: întâi cea cu abonament, apoi cea mai nouă
    select m.id into v_member from public.members m
     where lower(btrim(m.email)) = v_email
     order by (m.plan <> 'none') desc, m.created desc, m.id
     limit 1;
  end if;
  if v_member is null and p_create and v_email <> '' then
    insert into public.members (parent, email, child, plan, source, notes)
    values (coalesce(nullif(left(v_name, 200), ''), split_part(v_email, '@', 1)), v_email, '', 'none', 'Stripe',
            'Familie creată automat la prima plată online (Stripe). Completează copiii în fișă.')
    returning id into v_member;
    v_created := true;
  end if;
  if v_member is not null and v_customer is not null then
    update public.members m set stripe_customer_id = v_customer
     where m.id = v_member and m.stripe_customer_id is null
       and not exists (select 1 from public.members m2 where m2.stripe_customer_id = v_customer);
  end if;
  return jsonb_build_object('member_id', v_member, 'created', v_created);
end;
$$;

-- ---------- webhook: idempotență ----------
-- întoarce 'new' (prima livrare), 'retry' (livrat înainte, dar neterminat / cu eroare) sau 'done' (deja procesat)
create or replace function public.stripe_event_begin(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id   text := p ->> 'id';
  v_done timestamptz;
begin
  if coalesce(v_id, '') !~ '^evt_[A-Za-z0-9_]{1,250}$' then
    raise exception 'stripe_event_begin: id invalid';
  end if;
  insert into public.stripe_events (id, type, livemode, created_at)
  values (v_id, left(coalesce(p ->> 'type', ''), 100), coalesce((p ->> 'livemode')::boolean, false),
          case when p ? 'created' then to_timestamp((p ->> 'created')::bigint) end)
  on conflict (id) do nothing;
  if found then
    return jsonb_build_object('state', 'new');
  end if;
  select e.processed_at into v_done from public.stripe_events e where e.id = v_id;
  if v_done is not null then
    return jsonb_build_object('state', 'done');
  end if;
  update public.stripe_events e set attempts = e.attempts + 1 where e.id = v_id;
  return jsonb_build_object('state', 'retry');
end;
$$;

create or replace function public.stripe_event_finish(p jsonb)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  update public.stripe_events e
     set processed_at = case when nullif(p ->> 'error', '') is null then now() end,
         error        = left(nullif(p ->> 'error', ''), 2000)
   where e.id = p ->> 'id'
  returning jsonb_build_object('id', e.id, 'processed', e.processed_at is not null);
$$;

-- ---------- o încasare plătită (abonament: o lună plătită; produs: un ebook) ----------
-- p: kind (abonament | produs), offer_id, price_id, member_id, customer_id, email, name, amount, list_price, discount,
--    coupon_code, paid_at (epoch), invoice_id, session_id, payment_intent_id, subscription_id, period_end (epoch)
create or replace function public.stripe_apply_payment(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind     text := p ->> 'kind';
  v_invoice  text := nullif(p ->> 'invoice_id', '');
  v_session  text := nullif(p ->> 'session_id', '');
  v_pi       text := nullif(p ->> 'payment_intent_id', '');
  v_sub      text := nullif(p ->> 'subscription_id', '');
  v_email    text := lower(btrim(coalesce(p ->> 'email', '')));
  v_name     text := left(btrim(coalesce(p ->> 'name', '')), 200);
  v_amount   numeric(10,2) := (p ->> 'amount')::numeric;
  v_list     numeric(10,2) := nullif(p ->> 'list_price', '')::numeric;
  v_disc     numeric(10,2) := greatest(coalesce(nullif(p ->> 'discount', '')::numeric, 0), 0);
  v_coupon   text := upper(btrim(left(coalesce(p ->> 'coupon_code', ''), 60)));
  v_paid     bigint := coalesce(nullif(p ->> 'paid_at', '')::bigint, extract(epoch from now())::bigint);
  v_end      bigint := nullif(p ->> 'period_end', '')::bigint;
  v_offer    public.offers;
  v_res      jsonb;
  v_member   text;
  v_parent   text;
  v_pay      text;
  v_expires  date;
begin
  if v_kind not in ('abonament', 'produs') then raise exception 'stripe_apply_payment: kind invalid'; end if;
  if v_amount is null or v_amount < 0 then raise exception 'stripe_apply_payment: sumă invalidă'; end if;
  if v_kind = 'abonament' and v_invoice is null then raise exception 'stripe_apply_payment: lipsește factura Stripe'; end if;
  if v_kind = 'produs' and v_session is null then raise exception 'stripe_apply_payment: lipsește sesiunea Stripe'; end if;

  -- deja înregistrată? (livrare repetată, sau pagina de succes a scris-o înaintea webhook-ului)
  select py.id, py.member_id into v_pay, v_member from public.payments py
   where (v_invoice is not null and py.stripe_invoice_id = v_invoice)
      or (v_session is not null and py.stripe_checkout_session_id = v_session)
   limit 1;
  if v_pay is not null then
    return jsonb_build_object('duplicate', true, 'payment_id', v_pay, 'member_id', v_member);
  end if;

  v_offer := public.stripe_find_offer(p ->> 'price_id', p ->> 'offer_id');
  if v_offer.id is null then raise exception 'stripe_apply_payment: oferta nu există în CRM (price %, offer %)', p ->> 'price_id', p ->> 'offer_id'; end if;
  if v_kind = 'abonament' and (v_offer.kind <> 'plan' or coalesce(v_offer.crm_plan, '') not in ('standard', 'family', 'materiale')) then
    raise exception 'stripe_apply_payment: oferta % nu e un abonament cu plan CRM', v_offer.id;
  end if;
  if v_kind = 'produs' and v_offer.kind <> 'ebook' then
    raise exception 'stripe_apply_payment: oferta % nu e un ebook', v_offer.id;
  end if;

  -- abonament: familia se găsește sau se creează; ebook: se leagă doar de o familie existentă, altfel rămâne pe email
  v_res := public.stripe_resolve_member(p, v_kind = 'abonament');
  v_member := v_res ->> 'member_id';
  if v_kind = 'abonament' and v_member is null then raise exception 'stripe_apply_payment: plata nu are email de client'; end if;
  select m.parent into v_parent from public.members m where m.id = v_member;

  insert into public.payments (member_id, amount, date, plan, method, kind, product_id, buyer_name, buyer_email,
                               list_price, discount, coupon_code, source, stripe_checkout_session_id, stripe_invoice_id,
                               stripe_payment_intent_id, stripe_subscription_id)
  values (v_member, v_amount, public.stripe_ro_date(v_paid),
          case when v_kind = 'abonament' then v_offer.crm_plan else '' end,
          'Card site', v_kind,
          case when v_kind = 'produs' then v_offer.id end,
          case when v_kind = 'produs' then coalesce(nullif(v_name, ''), v_parent, '') else '' end,
          case when v_kind = 'produs' then v_email else '' end,
          coalesce(v_list, v_amount + v_disc), v_disc, v_coupon, 'stripe', v_session, v_invoice, v_pi, v_sub)
  on conflict do nothing
  returning id into v_pay;
  if v_pay is null then  -- scrisă în paralel de altă cerere (index unic)
    return jsonb_build_object('duplicate', true, 'member_id', v_member);
  end if;

  if v_kind = 'abonament' then
    v_expires := case when v_end is not null then public.stripe_ro_date(v_end) end;
    update public.members m
       set plan = v_offer.crm_plan,
           expires = case when v_expires is null then m.expires
                          when m.expires is null or m.expires < v_expires then v_expires else m.expires end
     where m.id = v_member;
    if v_sub is not null then
      update public.stripe_subscriptions s set member_id = v_member, updated_at = now()
       where s.stripe_subscription_id = v_sub and s.member_id is null;
    end if;
  end if;
  if v_coupon <> '' then
    update public.coupons c set times_used = c.times_used + 1 where c.code = v_coupon;
  end if;

  perform public.stripe_log(format('Stripe · %s %s lei · %s · %s%s%s',
    case when v_kind = 'abonament' then 'Încasare' else 'Vânzare' end,
    to_char(v_amount, 'FM999999990.00'), v_offer.name,
    coalesce(nullif(v_parent, ''), nullif(v_name, ''), 'client nou'),
    case when v_coupon <> '' then ' · ' || v_coupon else '' end,
    case when (v_res ->> 'created')::boolean then ' · familie nouă' else '' end));
  return jsonb_build_object('duplicate', false, 'payment_id', v_pay, 'member_id', v_member,
                            'member_created', (v_res ->> 'created')::boolean, 'plan', v_offer.crm_plan, 'expires', v_expires);
end;
$$;

-- ---------- checkout de abonament terminat: leagă clientul Stripe și abonamentul de familie (fără bani) ----------
create or replace function public.stripe_link_checkout(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_res jsonb;
  v_sub text := nullif(p ->> 'subscription_id', '');
begin
  v_res := public.stripe_resolve_member(p, true);
  if v_sub is not null and v_res ->> 'member_id' is not null then
    update public.stripe_subscriptions s set member_id = v_res ->> 'member_id', updated_at = now()
     where s.stripe_subscription_id = v_sub and s.member_id is null;
  end if;
  return v_res;
end;
$$;

-- ---------- abonament creat / modificat / anulat ----------
-- p: subscription_id, customer_id, member_id, status, price_id, offer_id, period_end, cancel_at_period_end,
--    canceled_at, ended_at, event_created (epoch; un eveniment mai vechi decât cel aplicat deja e ignorat)
create or replace function public.stripe_apply_subscription(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sub      text := p ->> 'subscription_id';
  v_status   text := left(coalesce(p ->> 'status', ''), 40);
  v_customer text := nullif(p ->> 'customer_id', '');
  v_evt      timestamptz := to_timestamp(coalesce(nullif(p ->> 'event_created', '')::bigint, extract(epoch from now())::bigint));
  v_end      timestamptz := case when nullif(p ->> 'period_end', '') is not null then to_timestamp((p ->> 'period_end')::bigint) end;
  v_ended    timestamptz := case when nullif(p ->> 'ended_at', '') is not null then to_timestamp((p ->> 'ended_at')::bigint) end;
  v_cape     boolean := coalesce((p ->> 'cancel_at_period_end')::boolean, false);
  v_offer    public.offers;
  v_old      public.stripe_subscriptions;
  v_member   text;
  v_parent   text;
  v_applied  boolean;
begin
  if coalesce(v_sub, '') !~ '^sub_[A-Za-z0-9_]{1,250}$' then raise exception 'stripe_apply_subscription: id invalid'; end if;
  select * into v_old from public.stripe_subscriptions s where s.stripe_subscription_id = v_sub;
  v_offer := public.stripe_find_offer(p ->> 'price_id', p ->> 'offer_id');

  v_member := nullif(p ->> 'member_id', '');
  if v_member is not null and not exists (select 1 from public.members m where m.id = v_member) then v_member := null; end if;
  if v_member is null then v_member := v_old.member_id; end if;
  if v_member is null and v_customer is not null then
    select m.id into v_member from public.members m where m.stripe_customer_id = v_customer;
  end if;

  insert into public.stripe_subscriptions as s (stripe_subscription_id, stripe_customer_id, member_id, offer_id, plan, stripe_price_id,
                                                status, current_period_end, cancel_at_period_end, canceled_at, ended_at, last_event_at)
  values (v_sub, v_customer, v_member, v_offer.id, v_offer.crm_plan, nullif(p ->> 'price_id', ''), v_status, v_end, v_cape,
          case when nullif(p ->> 'canceled_at', '') is not null then to_timestamp((p ->> 'canceled_at')::bigint) end, v_ended, v_evt)
  on conflict (stripe_subscription_id) do update
     set stripe_customer_id   = coalesce(excluded.stripe_customer_id, s.stripe_customer_id),
         member_id            = coalesce(excluded.member_id, s.member_id),
         offer_id             = coalesce(excluded.offer_id, s.offer_id),
         plan                 = coalesce(excluded.plan, s.plan),
         stripe_price_id      = coalesce(excluded.stripe_price_id, s.stripe_price_id),
         status               = excluded.status,
         current_period_end   = coalesce(excluded.current_period_end, s.current_period_end),
         cancel_at_period_end = excluded.cancel_at_period_end,
         canceled_at          = excluded.canceled_at,
         ended_at             = excluded.ended_at,
         last_event_at        = excluded.last_event_at,
         updated_at           = now()
   where s.last_event_at is null or excluded.last_event_at >= s.last_event_at
  returning true into v_applied;
  if v_applied is null then
    return jsonb_build_object('stale', true);   -- un eveniment mai nou a fost deja aplicat
  end if;

  if v_member is not null then
    select m.parent into v_parent from public.members m where m.id = v_member;
    if v_status in ('canceled', 'incomplete_expired') then
      -- abonament încheiat: accesul nu trece de data încheierii (la anularea „la sfârșitul perioadei” data e aceeași);
      -- doar dacă familia nu mai are alt abonament Stripe în desfășurare
      if v_ended is not null and not exists (
           select 1 from public.stripe_subscriptions o
            where o.member_id = v_member and o.stripe_subscription_id <> v_sub
              and o.status in ('active', 'trialing', 'past_due')) then
        update public.members m set expires = public.stripe_ro_date(extract(epoch from v_ended)::bigint)
         where m.id = v_member and m.expires is not null and m.expires > public.stripe_ro_date(extract(epoch from v_ended)::bigint);
      end if;
      if coalesce(v_old.status, '') not in ('canceled', 'incomplete_expired') then
        perform public.stripe_log(format('Stripe · Abonament încheiat · %s · %s', coalesce(v_offer.name, v_old.plan, '?'), coalesce(v_parent, '?')));
      end if;
    elsif v_status in ('active', 'trialing') and v_offer.crm_plan in ('standard', 'family', 'materiale') then
      -- schimbare de plan din Stripe (ex. STANDARD → FAMILY): planul familiei urmează abonamentul
      update public.members m set plan = v_offer.crm_plan
       where m.id = v_member and m.plan is distinct from v_offer.crm_plan and m.plan <> 'none'
         and v_old.stripe_subscription_id is not null and v_old.plan is distinct from v_offer.crm_plan;
      if v_cape and not coalesce(v_old.cancel_at_period_end, false) then
        perform public.stripe_log(format('Stripe · Anulare programată la sfârșitul perioadei · %s · %s', coalesce(v_offer.name, '?'), coalesce(v_parent, '?')));
      elsif not v_cape and coalesce(v_old.cancel_at_period_end, false) then
        perform public.stripe_log(format('Stripe · Anularea a fost retrasă · %s · %s', coalesce(v_offer.name, '?'), coalesce(v_parent, '?')));
      end if;
    end if;
  end if;
  return jsonb_build_object('stale', false, 'member_id', v_member, 'status', v_status, 'plan', v_offer.crm_plan);
end;
$$;

-- ---------- plată de abonament eșuată (Stripe reîncearcă singur; accesul se oprește la data „expires”) ----------
create or replace function public.stripe_note_payment_failed(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member text;
  v_parent text;
begin
  select m.id, m.parent into v_member, v_parent from public.members m
   where m.stripe_customer_id = nullif(p ->> 'customer_id', '')
      or (nullif(p ->> 'customer_id', '') is null and lower(btrim(m.email)) = lower(btrim(coalesce(p ->> 'email', ''))) and btrim(m.email) <> '')
   limit 1;
  perform public.stripe_log(format('Stripe · Plată eșuată (încercarea %s) · %s lei · %s',
    coalesce(p ->> 'attempt_count', '?'), to_char(coalesce(nullif(p ->> 'amount', '')::numeric, 0), 'FM999999990.00'),
    coalesce(v_parent, 'client necunoscut')));
  return jsonb_build_object('member_id', v_member);
end;
$$;

-- ---------- rambursare (charge.refunded): suma rambursată cumulată, din Stripe ----------
create or replace function public.stripe_apply_refund(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pi     text := nullif(p ->> 'payment_intent_id', '');
  v_inv    text := nullif(p ->> 'invoice_id', '');
  v_amount numeric(10,2) := coalesce(nullif(p ->> 'amount_refunded', '')::numeric, 0);
  v_pay    public.payments;
  v_who    text;
begin
  select * into v_pay from public.payments py
   where (v_pi is not null and py.stripe_payment_intent_id = v_pi)
      or (v_inv is not null and py.stripe_invoice_id = v_inv)
   limit 1;
  if v_pay.id is null then
    return jsonb_build_object('found', false);
  end if;
  if v_amount <= v_pay.refunded_amount then
    return jsonb_build_object('found', true, 'payment_id', v_pay.id, 'changed', false);
  end if;
  update public.payments py
     set refunded_amount = least(v_amount, py.amount), refunded_at = now(),
         stripe_payment_intent_id = coalesce(py.stripe_payment_intent_id, v_pi)
   where py.id = v_pay.id;
  select coalesce(nullif(m.parent, ''), nullif(v_pay.buyer_name, ''), 'client') into v_who from public.members m where m.id = v_pay.member_id;
  perform public.stripe_log(format('Stripe · Rambursare %s lei din %s lei · %s', to_char(least(v_amount, v_pay.amount), 'FM999999990.00'),
    to_char(v_pay.amount, 'FM999999990.00'), coalesce(v_who, nullif(v_pay.buyer_name, ''), 'client')));
  return jsonb_build_object('found', true, 'payment_id', v_pay.id, 'changed', true, 'full', v_amount >= v_pay.amount);
end;
$$;

-- ---------- checkout: oferta de vândut (prețul din Stripe, nu din browser) ----------
create or replace function public.stripe_checkout_offer(p jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', o.id, 'kind', o.kind, 'name', o.name, 'price', o.price, 'currency', o.currency,
                            'crm_plan', o.crm_plan, 'stripe_price_id', o.stripe_price_id)
    from public.offers o
   where o.id = p ->> 'offer_id'
     and o.visible
     and o.kind in ('plan', 'ebook')
     and o.price is not null and o.price > 0
     and (o.kind = 'ebook' or o.crm_plan in ('standard', 'family', 'materiale'))
     and coalesce(o.stripe_price_id, '') <> '';
$$;

-- ---------- părintele logat în portal: familia lui (același email), clientul Stripe și abonamentele în desfășurare ----------
create or replace function public.stripe_member_context(p jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
           'member_id', m.id, 'email', lower(btrim(m.email)), 'parent', m.parent, 'stripe_customer_id', m.stripe_customer_id,
           'live_plans', coalesce((select jsonb_agg(distinct s.plan) from public.stripe_subscriptions s
                                    where s.member_id = m.id and s.status in ('active', 'trialing', 'past_due', 'unpaid', 'incomplete')
                                      and s.plan is not null), '[]'::jsonb))
    from public.members m
   where m.id = p ->> 'member_id'
     and btrim(m.email) <> ''
     and lower(btrim(m.email)) = lower(btrim(coalesce(p ->> 'email', '')));
$$;

-- ---------- pagina de succes: o descărcare a ebook-ului cumpărat (cel mult p.max pe cumpărare) ----------
-- p: session_id, max, count (true = consumă o descărcare). Întoarce status: ok | not_found | refunded | no_file | limit
create or replace function public.stripe_claim_download(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_max   int := greatest(coalesce(nullif(p ->> 'max', '')::int, 5), 1);
  v_count boolean := coalesce((p ->> 'count')::boolean, false);
  v_pay   public.payments;
  v_file  public.media_files;
  v_name  text;
begin
  select * into v_pay from public.payments py
   where py.stripe_checkout_session_id = nullif(p ->> 'session_id', '') and py.kind = 'produs'
   for update;
  if v_pay.id is null then return jsonb_build_object('status', 'not_found'); end if;
  select o.name into v_name from public.offers o where o.id = v_pay.product_id;
  if v_pay.refunded_amount > 0 and v_pay.refunded_amount >= v_pay.amount then
    return jsonb_build_object('status', 'refunded', 'offer_name', v_name);
  end if;
  select * into v_file from public.media_files f
   where f.offer_id = v_pay.product_id and coalesce(f.storage_path, '') <> ''
   order by (f.mime = 'application/pdf') desc, f.name, f.id
   limit 1;
  if v_file.id is null then
    return jsonb_build_object('status', 'no_file', 'offer_name', v_name);
  end if;
  if v_pay.download_count >= v_max then
    return jsonb_build_object('status', 'limit', 'offer_name', v_name, 'left', 0);
  end if;
  if v_count then
    update public.payments py set download_count = py.download_count + 1, last_download_at = now() where py.id = v_pay.id;
  end if;
  return jsonb_build_object('status', 'ok', 'offer_name', v_name, 'storage_path', v_file.storage_path, 'file_name', v_file.name,
                            'left', v_max - v_pay.download_count - case when v_count then 1 else 0 end);
end;
$$;

-- ---------- stripe-sync-products: ofertele de pus în Stripe și salvarea id-urilor ----------
create or replace function public.stripe_offers_for_sync(p jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', o.id, 'kind', o.kind, 'name', o.name, 'description', o.description, 'price', o.price, 'currency', o.currency,
           'billing_cycle', o.billing_cycle, 'crm_plan', o.crm_plan, 'stripe_product_id', o.stripe_product_id,
           'stripe_price_id', o.stripe_price_id) order by o.kind, o.name), '[]'::jsonb)
    from public.offers o
   where o.visible and o.kind in ('plan', 'ebook') and o.price is not null and o.price > 0
     and (o.kind = 'ebook' or o.crm_plan in ('standard', 'family', 'materiale'));
$$;

create or replace function public.stripe_save_offer_ids(p jsonb)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  update public.offers o
     set stripe_product_id = p ->> 'product_id', stripe_price_id = p ->> 'price_id', stripe_synced_at = now()
   where o.id = p ->> 'offer_id'
     and coalesce(p ->> 'product_id', '') ~ '^prod_[A-Za-z0-9]+$'
     and coalesce(p ->> 'price_id', '') ~ '^price_[A-Za-z0-9]+$'
  returning jsonb_build_object('offer_id', o.id, 'price_id', o.stripe_price_id);
$$;

-- ---------- drepturi: doar service_role (edge functions); Supabase dă implicit EXECUTE lui anon / authenticated ----------
do $$
declare f text;
begin
  foreach f in array array[
    'public.stripe_ro_date(bigint)', 'public.stripe_log(text)', 'public.stripe_find_offer(text, text)',
    'public.stripe_resolve_member(jsonb, boolean)', 'public.stripe_event_begin(jsonb)', 'public.stripe_event_finish(jsonb)',
    'public.stripe_apply_payment(jsonb)', 'public.stripe_link_checkout(jsonb)', 'public.stripe_apply_subscription(jsonb)',
    'public.stripe_note_payment_failed(jsonb)', 'public.stripe_apply_refund(jsonb)', 'public.stripe_checkout_offer(jsonb)',
    'public.stripe_member_context(jsonb)', 'public.stripe_claim_download(jsonb)', 'public.stripe_offers_for_sync(jsonb)',
    'public.stripe_save_offer_ids(jsonb)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
