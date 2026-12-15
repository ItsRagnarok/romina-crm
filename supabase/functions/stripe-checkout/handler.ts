// stripe-checkout — creează o sesiune Stripe Checkout pentru o ofertă și întoarce adresa paginii de plată Stripe.
//
// Cerere:  POST { "offer_id": "<offers.id>", "coupon"?: "COD" }
//          din site.html (anonim) sau din portal.html (cu tokenul părintelui: Authorization: Bearer <jwt>)
// Răspuns: 200 { ok: true, url }   |   4xx/5xx { ok: false, code, error }
//
// Siguranță:
//   * Origine obligatorie și din ALLOWED_ORIGINS; adresele de întoarcere se construiesc DOAR din ea.
//   * Prețul NU vine din browser: oferta se citește din baza de date (vizibilă, cu stripe_price_id), iar prețul Stripe
//     e verificat (activ, RON, aceeași sumă ca în CRM, lunar la abonamente). Orice alt câmp din cerere e ignorat.
//   * Abonament (offers.kind = plan) → mode subscription; ebook → mode payment.
//   * metadata / client_reference_id = offer_id (+ member_id doar dacă tokenul e al unui părinte valid din portal).
//   * Un părinte cu abonament online în desfășurare nu poate cumpăra încă unul: e trimis la „Gestionează abonamentul”.
import { bearer, browserEndpoint, type Deps, HttpError, MSG, OFFER_ID_RE, portalParent, readJsonBody, rpc, serviceClient, stripeClient } from '../_shared/stripe-common.ts';

export const SUCCESS_PATH = '/plata-reusita.html';   // pagina de confirmare (e-book: linkul de descărcare)
export const CANCEL_PATH = '/site.html';
const COUPON_RE = /^[A-Z0-9_-]{2,40}$/;

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  return browserEndpoint(deps, 'stripe-checkout', ['POST'], async (req, origin) => {
    const body = await readJsonBody(req, 2048);
    const offerId = typeof body.offer_id === 'string' ? body.offer_id.trim() : '';
    if (!OFFER_ID_RE.test(offerId)) throw new HttpError(400, 'bad_request', 'Alege un abonament sau un e-book.');
    let coupon = '';
    if (body.coupon != null && body.coupon !== '') {
      coupon = typeof body.coupon === 'string' ? body.coupon.trim().toUpperCase() : '';
      if (!COUPON_RE.test(coupon)) throw new HttpError(400, 'bad_coupon', 'Codul de reducere nu este valid.');
    }

    const stripe = stripeClient(deps);
    const db = serviceClient(deps);
    const offer = await rpc(db, 'stripe_checkout_offer', { offer_id: offerId });
    if (!offer || !offer.stripe_price_id) throw new HttpError(404, 'not_found', 'Oferta nu mai este disponibilă pentru plata online.');
    const isPlan = offer.kind === 'plan';

    // prețul din Stripe trebuie să fie exact cel din CRM (altfel cineva a schimbat prețul fără sincronizare)
    let price: Record<string, unknown> & { recurring?: { interval?: string } | null };
    try {
      price = await stripe.prices.retrieve(offer.stripe_price_id);
    } catch {
      throw new HttpError(503, 'price_unavailable', 'Oferta nu poate fi plătită online acum. Te rugăm să revii puțin mai târziu.');
    }
    const expected = Math.round(Number(offer.price) * 100);
    if (!price || price.active !== true || String(price.currency).toLowerCase() !== 'ron' || price.unit_amount !== expected ||
        (isPlan ? price.recurring?.interval !== 'month' : !!price.recurring)) {
      throw new HttpError(409, 'price_mismatch', 'Oferta nu poate fi plătită online acum. Te rugăm să revii puțin mai târziu.');
    }

    const parent = await portalParent(deps, bearer(req), db);
    if (isPlan && parent && parent.live_plans.length) {
      throw new HttpError(409, 'has_subscription', 'Ai deja un abonament activ. Îl poți schimba sau anula din „Gestionează abonamentul”.');
    }

    const metadata: Record<string, string> = { offer_id: offer.id, source: 'crm' };
    if (parent) metadata.member_id = parent.member_id;
    if (coupon) metadata.coupon = coupon;

    const params: Record<string, unknown> = {
      mode: isPlan ? 'subscription' : 'payment',
      line_items: [{ price: offer.stripe_price_id, quantity: 1 }],
      client_reference_id: offer.id,
      metadata,
      locale: 'ro',
      billing_address_collection: 'auto',
      success_url: `${origin}${SUCCESS_PATH}?plata=ok&tip=${isPlan ? 'abonament' : 'ebook'}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}${CANCEL_PATH}?plata=anulata`,
    };
    if (isPlan) params.subscription_data = { metadata };
    else params.payment_intent_data = { metadata };
    if (parent?.stripe_customer_id) params.customer = parent.stripe_customer_id;
    else {
      if (parent) params.customer_email = parent.email;
      if (!isPlan) params.customer_creation = 'always';   // și cumpărătorii de ebook-uri au client Stripe (rambursări, istoric)
    }

    if (coupon) {
      // codul scris pe site: trebuie să existe ca „promotion code” activ în Stripe
      const list = await stripe.promotionCodes.list({ code: coupon, active: true, limit: 1 });
      const promo = list?.data?.[0];
      if (!promo) throw new HttpError(400, 'bad_coupon', 'Codul de reducere nu este valid sau a expirat.');
      params.discounts = [{ promotion_code: promo.id }];
    } else {
      params.allow_promotion_codes = true;   // codul se poate scrie și pe pagina Stripe
    }

    const session = await stripe.checkout.sessions.create(params);
    if (!session?.url || !/^https:\/\/[^\s]+$/.test(String(session.url))) {
      throw new HttpError(502, 'stripe', MSG.server);
    }
    return { url: session.url };
  });
}
