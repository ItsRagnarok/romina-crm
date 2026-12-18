// stripe-checkout — creează o sesiune Stripe Checkout pentru o ofertă și întoarce adresa paginii de plată Stripe.
//
// Cerere:  POST { "offer_id": "<offers.id>", "email"?: "...", "name"?: "...", "coupon"?: "COD" }
//          din plata.html (anonim, cheia publishable) sau din portal.html (cu tokenul părintelui: Authorization: Bearer <jwt>)
// Răspuns: 200 { ok: true, url }   |   4xx/5xx { ok: false, code, error }
//
// Siguranță:
//   * Origine obligatorie și din ALLOWED_ORIGINS; adresele de întoarcere se construiesc DOAR din ea.
//   * Prețul NU vine din browser: oferta se citește din baza de date (vizibilă, cu stripe_price_id), iar prețul Stripe
//     e verificat (activ, RON, aceeași sumă ca în CRM, lunar la abonamente). Orice alt câmp din cerere e ignorat.
//   * Abonament (offers.kind = plan) → mode subscription; ebook → mode payment.
//   * metadata / client_reference_id = offer_id (+ member_id doar dacă tokenul e al unui părinte valid din portal,
//     + buyer_name = numele scris pe plata.html). Emailul scris (validat, litere mici) devine customer_email, doar dacă
//     nu există deja un client Stripe al familiei logate; emailul familiei logate are prioritate.
//   * Codul de reducere se verifică ÎNTÂI în baza de date (stripe_coupon_check: activ, perioadă, produs, limită totală,
//     limită pe client) și abia apoi se cere lui Stripe promotion code-ul. Un cod care nu e în coupons e respins chiar
//     dacă există în Stripe. Spre Stripe pleacă DOAR acel cod (discounts); allow_promotion_codes e mereu false, ca
//     regula „o dată pe client” să nu poată fi ocolită pe pagina Stripe.
//   * Un părinte cu abonament online în desfășurare nu poate cumpăra încă unul: e trimis la „Gestionează abonamentul”.
import { bearer, browserEndpoint, type Deps, errText, HttpError, MSG, OFFER_ID_RE, portalParent, readJsonBody, rpc, serviceClient, stripeClient } from '../_shared/stripe-common.ts';

export const SUCCESS_PATH = '/plata-reusita.html';   // pagina de confirmare (e-book: linkul de descărcare)
export const CANCEL_PATH = '/';
export const PAY_PATH = '/plata.html';              // pagina noastră de plată; anularea întoarce aici, cu produsul
const COUPON_RE = /^[A-Z0-9_-]{2,40}$/;
const EMAIL_RE = /^[^\s@<>"'`,;:()[\]\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\.[A-Za-z]{2,24}$/;
export const MAX_EMAIL = 254;
export const MAX_NAME = 100;

// offers.id → cheia produsului din plata.html?produs=<cheie> (aceeași hartă ca OFFER_IDS din index.html, site-ul; un test le compară).
// O ofertă care lipsește de aici nu strică nimic: anularea o duce pe /?plata=anulata (site-ul).
export const PRODUCT_KEYS: Record<string, string> = {
  '01e82c02-d830-449e-aa22-95d5b869c937': 'standard',
  'd5959274-24bd-484f-b9b2-ed50d72da325': 'family',
  '0a193710-724c-4d97-88c0-636ed305b5a6': 'materiale',
  '4f1e17a9-129c-43ee-b1f7-5cf00e32b365': 'carte-descopera-emotiile',
  '645f619f-e5db-417e-9036-e94c6570b2aa': 'carte-mara',
  'c8969ad8-7c48-4fb8-be95-2edca9915a13': 'carte-natalia',
  '850c2302-8c0b-4161-ae58-6bd6965960d4': 'carte-40-idei',
  'b63cdd97-1ad3-443b-aa8d-13cb40d28e93': 'carte-60-idei',
  '3eb00491-ceac-4d5b-a7d4-3eaff77c373e': 'carte-mama-pilonul-1',
  '1e2633c2-5b87-4e6e-9428-65f38d8ae92a': 'carte-dragoste-de-lectura',
  'dda7f3fd-ce0a-45f0-ba59-212a56448389': 'carte-provocarea-30-zile',
};

const COUPON_MSG: Record<string, string> = {
  invalid: 'Codul nu este valid.',
  expired: 'Codul a expirat.',
  scope: 'Codul nu se aplică la acest produs.',
  used: 'Codul a fost deja folosit.',
};

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  return browserEndpoint(deps, 'stripe-checkout', ['POST'], async (req, origin) => {
    const body = await readJsonBody(req, 2048);
    const offerId = typeof body.offer_id === 'string' ? body.offer_id.trim() : '';
    if (!OFFER_ID_RE.test(offerId)) throw new HttpError(400, 'bad_request', 'Alege un abonament sau un e-book.');
    let coupon = '';
    if (body.coupon != null && body.coupon !== '') {
      coupon = typeof body.coupon === 'string' ? body.coupon.trim().toUpperCase() : '';
      if (!COUPON_RE.test(coupon)) throw new HttpError(400, 'bad_coupon', COUPON_MSG.invalid);
    }
    let email = '';
    if (body.email != null && body.email !== '') {
      email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (email.length > MAX_EMAIL || !EMAIL_RE.test(email)) throw new HttpError(400, 'bad_email', 'Scrie o adresă de email validă.');
    }
    let name = '';
    if (body.name != null && body.name !== '') {
      if (typeof body.name !== 'string') throw new HttpError(400, 'bad_name', 'Scrie numele tău.');
      // fără caractere de control, spații multiple colapsate, tăiat la MAX_NAME
      name = body.name.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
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

    const buyerEmail = parent?.email || email;
    // regula codului, pe server: baza de date hotărăște (reducerea o face apoi Stripe, cu acel promotion code)
    if (coupon) {
      if (!buyerEmail) throw new HttpError(400, 'email_required', 'Scrie adresa de email ca să putem folosi codul de reducere.');
      const chk = await rpc(db, 'stripe_coupon_check', { code: coupon, offer_id: offer.id, email: buyerEmail, member_id: parent?.member_id ?? '' });
      if (!chk?.ok) throw new HttpError(400, 'bad_coupon', COUPON_MSG[String(chk?.reason)] ?? COUPON_MSG.invalid);
    }

    const metadata: Record<string, string> = { offer_id: offer.id, source: 'crm' };
    if (parent) metadata.member_id = parent.member_id;
    if (coupon) metadata.coupon = coupon;
    if (name) metadata.buyer_name = name;
    const key = PRODUCT_KEYS[offer.id];

    const params: Record<string, unknown> = {
      mode: isPlan ? 'subscription' : 'payment',
      line_items: [{ price: offer.stripe_price_id, quantity: 1 }],
      client_reference_id: offer.id,
      metadata,
      locale: 'ro',
      billing_address_collection: 'auto',
      success_url: `${origin}${SUCCESS_PATH}?plata=ok&tip=${isPlan ? 'abonament' : 'ebook'}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: key ? `${origin}${PAY_PATH}?produs=${key}&plata=anulata` : `${origin}${CANCEL_PATH}?plata=anulata`,
      allow_promotion_codes: false,          // codurile se scriu doar pe pagina noastră (regula „o dată pe client”)
    };
    if (isPlan) params.subscription_data = { metadata };
    else params.payment_intent_data = { metadata };
    if (parent?.stripe_customer_id) params.customer = parent.stripe_customer_id;
    else {
      if (buyerEmail) params.customer_email = buyerEmail;
      if (!isPlan) params.customer_creation = 'always';   // și cumpărătorii de ebook-uri au client Stripe (rambursări, istoric)
    }

    if (coupon) {
      // trecut de regula din baza de date: trebuie să existe și ca „promotion code” activ în Stripe
      const list = await stripe.promotionCodes.list({ code: coupon, active: true, limit: 1 });
      const promo = list?.data?.[0];
      if (!promo) throw new HttpError(400, 'bad_coupon', COUPON_MSG.invalid);
      params.discounts = [{ promotion_code: promo.id }];
    }

    let session: Record<string, unknown> & { url?: string };
    try {
      session = await stripe.checkout.sessions.create(params);
    } catch (e) {
      // Stripe a refuzat codul (alt produs, doar la prima plată, sumă minimă …): mesajul lui nu se arată
      if (coupon && (e as { type?: string })?.type === 'StripeInvalidRequestError') {
        (deps.log ?? ((m: string) => console.log(m)))(`stripe-checkout: cod refuzat de Stripe: ${errText(e)}`);
        throw new HttpError(400, 'bad_coupon', COUPON_MSG.scope);
      }
      throw e;
    }
    if (!session?.url || !/^https:\/\/[^\s]+$/.test(String(session.url))) {
      throw new HttpError(502, 'stripe', MSG.server);
    }
    return { url: session.url };
  });
}
