// Transformă obiectele Stripe (sesiune Checkout, factură, abonament, plată) în datele pe care le scriu funcțiile SQL
// stripe_* din migrarea 20261215100000_stripe.sql. Sumele vin DOAR din obiectele Stripe (bani → lei).
// API-ul Stripe fixat (STRIPE_API_VERSION): factura are abonamentul în parent.subscription_details, perioada
// abonamentului e pe items (current_period_end), iar prețul unei linii în pricing.price_details.price.
// Pentru siguranță se citesc și câmpurile vechi (invoice.subscription, subscription.current_period_end, line.price).
import { type Any, idOf, lei } from './stripe-common.ts';

const str = (x: unknown): string => (typeof x === 'string' ? x : '');

// codul de reducere folosit (promotion code), dacă există; eșecul nu oprește înregistrarea plății
export async function discountCode(stripe: Any, kind: 'session' | 'invoice', obj: Any): Promise<string> {
  const fromMeta = str(obj?.metadata?.coupon) ||
    str(obj?.parent?.subscription_details?.metadata?.coupon) || str(obj?.subscription_details?.metadata?.coupon);
  const pick = (list: Any[]): string => {
    for (const d of list ?? []) {
      const pc = d?.promotion_code;
      if (pc && typeof pc === 'object' && pc.code) return String(pc.code);
      const c = d?.coupon ?? d?.source?.coupon;
      if (c && typeof c === 'object' && c.name) return String(c.name);
    }
    return '';
  };
  const direct = pick(obj?.discounts);
  if (direct) return direct;
  const has = (obj?.discounts?.length ?? 0) > 0 || Number(obj?.total_details?.amount_discount ?? 0) > 0 ||
    (obj?.total_discount_amounts ?? []).some((d: Any) => Number(d?.amount) > 0);
  if (!has || !obj?.id) return fromMeta;
  try {
    const full = kind === 'session'
      ? await stripe.checkout.sessions.retrieve(obj.id, { expand: ['discounts.promotion_code', 'discounts.coupon'] })
      : await stripe.invoices.retrieve(obj.id, { expand: ['discounts', 'discounts.promotion_code'] });
    return pick(full?.discounts) || fromMeta;
  } catch {
    return fromMeta;
  }
}

// sesiune Checkout plătită, cu un ebook (mode = payment) → stripe_apply_payment
export async function ebookPaymentFromSession(stripe: Any, s: Any): Promise<Record<string, unknown>> {
  const discount = lei(s.total_details?.amount_discount);
  return {
    kind: 'produs',
    offer_id: str(s.metadata?.offer_id) || str(s.client_reference_id),
    member_id: str(s.metadata?.member_id),
    customer_id: idOf(s.customer),
    email: str(s.customer_details?.email) || str(s.customer_email),
    name: str(s.customer_details?.name),
    amount: lei(s.amount_total),
    list_price: s.amount_subtotal != null ? lei(s.amount_subtotal) : lei(s.amount_total) + discount,
    discount,
    coupon_code: await discountCode(stripe, 'session', s),
    paid_at: s.created,
    session_id: s.id,
    payment_intent_id: idOf(s.payment_intent),
  };
}

export function invoiceSubscriptionId(inv: Any): string | null {
  return idOf(inv?.parent?.subscription_details?.subscription) ?? idOf(inv?.subscription) ?? null;
}

// factură de abonament plătită (prima lună și fiecare reînnoire) → stripe_apply_payment
export async function subscriptionPaymentFromInvoice(stripe: Any, inv: Any): Promise<Record<string, unknown> | null> {
  const subId = invoiceSubscriptionId(inv);
  if (!subId) return null;                       // factură care nu ține de un abonament: nu e a noastră
  const lines: Any[] = inv.lines?.data ?? [];
  let priceId = '';
  let periodEnd = 0;
  for (const l of lines) {
    const p = idOf(l?.pricing?.price_details?.price) ?? idOf(l?.price) ?? '';
    if (p && !priceId) priceId = p;
    if (Number(l?.period?.end) > periodEnd) periodEnd = Number(l.period.end);
  }
  const meta = inv.parent?.subscription_details?.metadata ?? inv.subscription_details?.metadata ?? {};
  const discount = lei((inv.total_discount_amounts ?? []).reduce((a: number, d: Any) => a + Number(d?.amount ?? 0), 0));
  return {
    kind: 'abonament',
    offer_id: str(meta.offer_id),
    price_id: priceId,
    member_id: str(meta.member_id),
    customer_id: idOf(inv.customer),
    email: str(inv.customer_email),
    name: str(inv.customer_name),
    amount: lei(inv.amount_paid),
    list_price: inv.subtotal != null ? lei(inv.subtotal) : lei(inv.amount_paid) + discount,
    discount,
    coupon_code: await discountCode(stripe, 'invoice', inv),
    paid_at: inv.status_transitions?.paid_at ?? inv.created,
    invoice_id: inv.id,
    subscription_id: subId,
    period_end: periodEnd || inv.period_end || null,
  };
}

// abonament (created / updated / deleted) → stripe_apply_subscription
export function subscriptionRecord(sub: Any, eventCreated: number): Record<string, unknown> {
  const items: Any[] = sub.items?.data ?? [];
  let periodEnd = Number(sub.current_period_end ?? 0);
  let priceId = '';
  for (const it of items) {
    if (Number(it?.current_period_end) > periodEnd) periodEnd = Number(it.current_period_end);
    if (!priceId) priceId = idOf(it?.price) ?? '';
  }
  return {
    subscription_id: sub.id,
    customer_id: idOf(sub.customer),
    member_id: str(sub.metadata?.member_id),
    offer_id: str(sub.metadata?.offer_id),
    price_id: priceId,
    status: str(sub.status),
    period_end: periodEnd || null,
    cancel_at_period_end: !!sub.cancel_at_period_end || (sub.cancel_at != null && sub.status !== 'canceled'),
    canceled_at: sub.canceled_at ?? null,
    ended_at: sub.ended_at ?? (sub.status === 'canceled' ? eventCreated : null),
    event_created: eventCreated,
  };
}
