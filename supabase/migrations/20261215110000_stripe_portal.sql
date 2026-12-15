-- Plăți online (Stripe) în portalul părinților: ce îi trebuie butonului „Gestionează abonamentul / cardul”.
-- Rulează după 20261215100000_stripe.sql. ADITIVĂ și idempotentă (create or replace). Nu atinge nicio tabelă.
--
-- portal_stripe(): pentru părintele logat în portal, întoarce
--   { "customer": true|false,                          -- familia are client Stripe (a plătit cel puțin o dată online)
--     "subscription": null | { status, plan, current_period_end, cancel_at_period_end } }   -- cel mai relevant abonament Stripe
-- Fără id-uri Stripe (cus_/sub_) spre browser: portalul are nevoie doar să știe dacă arată butonul.
-- Familia vine din public.my_member_id() (migrarea portalului, 20261210150000). Funcția e plpgsql, ca să se poată
-- crea în orice ordine față de migrarea portalului; fără ea, apelul dă eroare și portalul doar nu arată butonul.
-- SECURITY DEFINER, search_path gol; EXECUTE doar pentru authenticated (și service_role), nu pentru anon / public.

create or replace function public.portal_stripe()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_member text := public.my_member_id();
  v_customer text;
  v_sub jsonb;
begin
  if v_member is null then
    return jsonb_build_object('customer', false, 'subscription', null);
  end if;
  select m.stripe_customer_id into v_customer from public.members m where m.id = v_member;
  select jsonb_build_object('status', s.status, 'plan', s.plan, 'current_period_end', s.current_period_end,
                            'cancel_at_period_end', s.cancel_at_period_end)
    into v_sub
    from public.stripe_subscriptions s
   where s.member_id = v_member
   order by (s.status in ('active', 'trialing', 'past_due', 'unpaid')) desc, s.updated_at desc
   limit 1;
  return jsonb_build_object('customer', coalesce(v_customer, '') <> '', 'subscription', v_sub);
end;
$$;

revoke all on function public.portal_stripe() from public, anon;
grant execute on function public.portal_stripe() to authenticated, service_role;
