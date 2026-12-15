// stripe-webhook — primește evenimentele Stripe și le scrie în CRM.
//
// Adresa (de pus în Stripe → Developers → Webhooks): https://<proiect>.supabase.co/functions/v1/stripe-webhook
// Se deployează cu --no-verify-jwt (Stripe nu trimite un token Supabase); siguranța vine din semnătura Stripe.
//
// Pași: corpul BRUT → verificare semnătură (constructEventAsync + SubtleCryptoProvider, STRIPE_WEBHOOK_SECRET)
//   → 400 dacă lipsește / e greșită → jurnal stripe_events (idempotență: un eveniment deja procesat întoarce 200
//   fără să mai scrie nimic) → prelucrare → 200. La eroare: mesajul se păstrează în stripe_events.error și se întoarce
//   500, ca Stripe să reîncerce (prelucrarea e idempotentă: o încasare are id-uri Stripe unice în payments).
//
// Evenimente: checkout.session.completed, checkout.session.async_payment_succeeded, invoice.paid,
//   invoice.payment_failed, customer.subscription.created / updated / deleted, charge.refunded.
import { type Any, type Deps, errText, idOf, jsonResponse, lei, rpc, serviceClient, stripeClient } from '../_shared/stripe-common.ts';
import { ebookPaymentFromSession, subscriptionPaymentFromInvoice, subscriptionRecord } from '../_shared/stripe-records.ts';

export const HANDLED_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'charge.refunded',
];
const MAX_BODY = 1_000_000;

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const plain = (status: number, body: Record<string, unknown>) => jsonResponse(status, body);

  return async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return plain(405, { ok: false });
    const secret = deps.env('STRIPE_WEBHOOK_SECRET') ?? '';
    if (!/^whsec_[A-Za-z0-9+/=_-]+$/.test(secret)) {
      log('stripe-webhook: STRIPE_WEBHOOK_SECRET lipsește');
      return plain(500, { ok: false });
    }
    const sig = req.headers.get('stripe-signature') ?? '';
    if (!sig || sig.length > 2000) return plain(400, { ok: false, error: 'semnătură lipsă' });
    if (Number(req.headers.get('content-length') ?? '0') > MAX_BODY) return plain(413, { ok: false });
    const raw = await req.text();
    if (raw.length > MAX_BODY) return plain(413, { ok: false });

    let stripe: Any;
    let event: Any;
    try {
      stripe = stripeClient(deps);
    } catch {
      log('stripe-webhook: STRIPE_SECRET_KEY lipsește');
      return plain(500, { ok: false });
    }
    try {
      event = await stripe.webhooks.constructEventAsync(raw, sig, secret, undefined, deps.cryptoProvider);
    } catch {
      return plain(400, { ok: false, error: 'semnătură invalidă' });
    }

    let db: Any;
    try {
      db = serviceClient(deps);
      const begin = await rpc(db, 'stripe_event_begin', { id: event.id, type: event.type, livemode: !!event.livemode, created: event.created });
      if (begin?.state === 'done') return plain(200, { ok: true, duplicate: true });
    } catch (e) {
      log(`stripe-webhook: jurnalul evenimentelor nu e disponibil: ${errText(e)}`);
      return plain(500, { ok: false });
    }

    try {
      const result = await processEvent(stripe, db, event);
      await rpc(db, 'stripe_event_finish', { id: event.id, error: null });
      return plain(200, { ok: true, ...(result ? { result } : {}) });
    } catch (e) {
      const msg = errText(e);
      log(`stripe-webhook: ${event.type} ${event.id}: ${msg}`);
      try { await rpc(db, 'stripe_event_finish', { id: event.id, error: msg }); } catch { /* deja logat */ }
      return plain(500, { ok: false });
    }
  };
}

export async function processEvent(stripe: Any, db: Any, event: Any): Promise<string | null> {
  const obj = event.data?.object ?? {};
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      if (obj.metadata?.source !== 'crm' && !obj.metadata?.offer_id) return 'ignorat: sesiune din afara CRM-ului';
      if (obj.mode === 'subscription') {
        // banii lunii întâi vin cu invoice.paid; aici doar legăm clientul și abonamentul de familie
        await rpc(db, 'stripe_link_checkout', {
          member_id: obj.metadata?.member_id ?? '', customer_id: idOf(obj.customer),
          email: obj.customer_details?.email ?? obj.customer_email ?? '', name: obj.customer_details?.name ?? '',
          subscription_id: idOf(obj.subscription),
        });
        return 'abonament legat';
      }
      if (obj.mode === 'payment') {
        // no_payment_required = cod de reducere 100% (ex. AUGUST21): Stripe a confirmat comanda fără plată
        if (obj.payment_status !== 'paid' && obj.payment_status !== 'no_payment_required') return 'în așteptarea plății';
        const r = await rpc(db, 'stripe_apply_payment', await ebookPaymentFromSession(stripe, obj));
        return r?.duplicate ? 'deja înregistrată' : 'ebook înregistrat';
      }
      return 'ignorat';
    }
    case 'invoice.paid': {
      const p = await subscriptionPaymentFromInvoice(stripe, obj);
      if (!p) return 'ignorat: factura nu ține de un abonament';
      const r = await rpc(db, 'stripe_apply_payment', p);
      return r?.duplicate ? 'deja înregistrată' : 'lună plătită';
    }
    case 'invoice.payment_failed': {
      await rpc(db, 'stripe_note_payment_failed', {
        customer_id: idOf(obj.customer), email: obj.customer_email ?? '', amount: lei(obj.amount_due), attempt_count: obj.attempt_count ?? null,
      });
      return 'plată eșuată notată';
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const r = await rpc(db, 'stripe_apply_subscription', subscriptionRecord(obj, Number(event.created)));
      return r?.stale ? 'ignorat: eveniment mai vechi' : 'abonament actualizat';
    }
    case 'charge.refunded': {
      const pi = idOf(obj.payment_intent);
      const amount = lei(obj.amount_refunded);
      let r = await rpc(db, 'stripe_apply_refund', { payment_intent_id: pi, amount_refunded: amount });
      if (!r?.found && pi) {
        // plățile de abonament sunt înregistrate după factură: căutăm factura plătită cu această plată
        const list = await stripe.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: pi }, limit: 1 });
        const invoiceId = idOf(list?.data?.[0]?.invoice);
        if (invoiceId) r = await rpc(db, 'stripe_apply_refund', { payment_intent_id: pi, invoice_id: invoiceId, amount_refunded: amount });
      }
      if (!r?.found) return 'ignorat: rambursare pentru o plată care nu e în CRM';
      return 'rambursare înregistrată';
    }
    default:
      return 'ignorat';
  }
}
