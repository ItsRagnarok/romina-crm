-- Plăți online (Stripe): regula codurilor de reducere, verificată pe SERVER înainte de pagina de plată.
-- Rulează după 20261210185000_coupons_wix.sql (tabelul coupons) și 20261215100000_stripe.sql. ADITIVĂ și idempotentă
-- (create or replace). Nu atinge nicio tabelă și nu scrie nimic: doar citește coupons, offers, members, payments.
--
-- stripe_coupon_check(p jsonb) — p: { code, offer_id, email, member_id? }
--   întoarce { ok: true,  code, name, discount_type, value, discounted_cycles }
--        sau { ok: false, reason: invalid | expired | scope | used }
--   invalid = nu există în coupons, dezactivat sau încă nevalabil     → „Codul nu este valid.”
--   expired = data de azi (ziua calendaristică, Europe/Bucharest) e după expires_at → „Codul a expirat.”
--   scope   = nu se aplică la oferta aleasă (abonament / e-book, plans, offer_ids)  → „Codul nu se aplică la acest produs.”
--   used    = limita totală sau limita pe client a fost atinsă                       → „Codul a fost deja folosit.”
-- Aceleași reguli ca în CRM (index.html: couponBlock / couponState):
--   * activ; starts_at / expires_at în zile calendaristice Europe/Bucharest, inclusiv;
--   * scope all | plans (abonamente) | products (e-book-uri); abonament: plans (gol = toate), iar dacă plans e gol și
--     offer_ids nu, oferta trebuie să fie în offer_ids; e-book: offer_ids (gol = toate);
--   * limita totală: folosit = greatest(times_used, încasările cu acest cod) (times_used include comenzile Wix importate);
--   * limita pe client (și, la abonamente, discounted_cycles): încasările cu acest cod ale cumpărătorului, găsit după
--     emailul lui (lower(members.email) → familia, sau lower(payments.buyer_email)) sau după familia logată (member_id).
-- Un cod care nu e în coupons e respins, chiar dacă există în Stripe. SECURITY DEFINER, search_path gol;
-- EXECUTE doar pentru service_role (se apelează din funcția stripe-checkout, niciodată din browser).

create or replace function public.stripe_coupon_check(p jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_code   text := upper(btrim(left(coalesce(p ->> 'code', ''), 60)));
  v_email  text := lower(btrim(left(coalesce(p ->> 'email', ''), 254)));
  v_member text := nullif(btrim(coalesce(p ->> 'member_id', '')), '');
  v_today  date := (now() at time zone 'Europe/Bucharest')::date;
  v_offer  public.offers;
  v_c      public.coupons;
  v_plan   boolean;
  v_used   int;
  v_cust   int;
begin
  select * into v_c from public.coupons c where c.code = v_code;
  select * into v_offer from public.offers o where o.id = p ->> 'offer_id';
  if v_code = '' or v_c.id is null or v_offer.id is null or not v_c.active then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if v_c.starts_at is not null and v_today < (v_c.starts_at at time zone 'Europe/Bucharest')::date then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if v_c.expires_at is not null and v_today > (v_c.expires_at at time zone 'Europe/Bucharest')::date then
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;

  v_plan := v_offer.kind = 'plan';
  if (v_c.scope = 'plans' and not v_plan) or (v_c.scope = 'products' and v_plan)
     or (v_plan and cardinality(v_c.plans) > 0 and not (v_offer.crm_plan = any (v_c.plans)))
     or (v_plan and cardinality(v_c.plans) = 0 and cardinality(v_c.offer_ids) > 0 and not (v_offer.id = any (v_c.offer_ids)))
     or (not v_plan and cardinality(v_c.offer_ids) > 0 and not (v_offer.id = any (v_c.offer_ids))) then
    return jsonb_build_object('ok', false, 'reason', 'scope');
  end if;

  if v_c.usage_limit is not null then
    select count(*) into v_used from public.payments py where py.coupon_code = v_c.code;
    if greatest(v_c.times_used, v_used) >= v_c.usage_limit then
      return jsonb_build_object('ok', false, 'reason', 'used');
    end if;
  end if;

  if v_c.limit_per_customer is not null or (v_plan and v_c.discounted_cycles is not null) then
    select count(*) into v_cust
      from public.payments py
     where py.coupon_code = v_c.code
       and ((v_email <> '' and lower(btrim(py.buyer_email)) = v_email)
         or (v_member is not null and py.member_id = v_member)
         or (v_email <> '' and py.member_id in (select m.id from public.members m where lower(btrim(m.email)) = v_email)));
    if (v_c.limit_per_customer is not null and v_cust >= v_c.limit_per_customer)
       or (v_plan and v_c.discounted_cycles is not null and v_cust >= v_c.discounted_cycles) then
      return jsonb_build_object('ok', false, 'reason', 'used');
    end if;
  end if;

  return jsonb_build_object('ok', true, 'code', v_c.code, 'name', v_c.name, 'discount_type', v_c.discount_type,
                            'value', v_c.value, 'discounted_cycles', v_c.discounted_cycles);
end;
$$;

revoke all on function public.stripe_coupon_check(jsonb) from public, anon, authenticated;
grant execute on function public.stripe_coupon_check(jsonb) to service_role;
