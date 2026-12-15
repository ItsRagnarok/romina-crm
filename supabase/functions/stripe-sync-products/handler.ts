// stripe-sync-products — doar pentru adminii CRM: pune ofertele din CRM (abonamente + ebook-uri) în Stripe, ca
// produse și prețuri în RON, și salvează id-urile în offers.stripe_product_id / stripe_price_id. Nimeni nu copiază id-uri.
//
// Cerere:  POST { "dry_run"?: true }  cu Authorization: Bearer <tokenul adminului logat în CRM>
// Răspuns: 200 { ok: true, dry_run, mode: 'test' | 'live', results: [{ offer_id, name, action, price_id }] }
//   action: neschimbat | creat | preț nou (prețul vechi e arhivat; abonamentele existente rămân pe prețul lor)
// Se poate rula oricând (idempotent). După trecerea la cheile live, id-urile de test nu mai există în Stripe și
// funcția creează automat produsele și prețurile live.
import { type Any, bearer, browserEndpoint, type Deps, errText, HttpError, readJsonBody, rpc, serviceClient, stripeClient, userClient } from '../_shared/stripe-common.ts';

const missing = (e: Any) => e?.code === 'resource_missing' || e?.statusCode === 404 || e?.raw?.code === 'resource_missing';

function interval(billingCycle: unknown): { interval: 'month'; interval_count: number } {
  const m = /^(\d{1,2})\s*MONTH/i.exec(String(billingCycle ?? ''));
  return { interval: 'month', interval_count: m ? Math.max(1, Number(m[1])) : 1 };
}

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  const log = deps.log ?? ((m: string) => console.log(m));
  return browserEndpoint(deps, 'stripe-sync-products', ['POST'], async (req) => {
    const body = await readJsonBody(req, 1024);
    const dryRun = body.dry_run === true;
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Trebuie să fii autentificat în CRM ca administrator.');
    const uc = userClient(deps, token);
    const { data: u, error: uErr } = await uc.auth.getUser(token);
    if (uErr || !u?.user) throw new HttpError(401, 'unauthenticated', 'Sesiunea a expirat. Autentifică-te din nou în CRM.');
    const { data: isAdmin, error: aErr } = await uc.rpc('is_crm_admin');
    if (aErr || isAdmin !== true) throw new HttpError(403, 'forbidden', 'Doar administratorii CRM pot sincroniza oferta cu Stripe.');

    const stripe = stripeClient(deps);
    const db = serviceClient(deps);
    const offers: Any[] = (await rpc(db, 'stripe_offers_for_sync', {})) ?? [];
    const results: Any[] = [];

    for (const o of offers) {
      const amount = Math.round(Number(o.price) * 100);
      const isPlan = o.kind === 'plan';
      const rec = isPlan ? interval(o.billing_cycle) : null;
      const r: Any = { offer_id: o.id, name: o.name, price: Number(o.price), action: 'neschimbat', price_id: o.stripe_price_id ?? null };
      try {
        let product: Any = null;
        if (o.stripe_product_id) {
          try { product = await stripe.products.retrieve(o.stripe_product_id); } catch (e) { if (!missing(e)) throw e; }
          if (product?.deleted) product = null;
        }
        let price: Any = null;
        if (o.stripe_price_id) {
          try { price = await stripe.prices.retrieve(o.stripe_price_id); } catch (e) { if (!missing(e)) throw e; }
        }
        const priceOk = price && product && price.active === true && idOfP(price.product) === product.id &&
          String(price.currency).toLowerCase() === 'ron' && price.unit_amount === amount &&
          (isPlan ? price.recurring?.interval === 'month' && Number(price.recurring?.interval_count ?? 1) === rec!.interval_count : !price.recurring);
        if (priceOk && product.name === o.name && product.active !== false) { results.push(r); continue; }
        if (dryRun) {
          r.action = !product ? 'creat' : !priceOk ? 'preț nou' : 'actualizat';
          results.push(r);
          continue;
        }
        if (!product) {
          product = await stripe.products.create(
            { name: o.name, ...(o.description ? { description: String(o.description).slice(0, 500) } : {}), metadata: { offer_id: o.id, kind: o.kind } },
            { idempotencyKey: `crm-product-${o.id}` });
          r.action = 'creat';
        } else if (product.name !== o.name || product.active === false) {
          product = await stripe.products.update(product.id, { name: o.name, active: true });
          r.action = 'actualizat';
        }
        if (!priceOk) {
          const created = await stripe.prices.create({
            product: product.id, currency: 'ron', unit_amount: amount, ...(rec ? { recurring: rec } : {}),
            lookup_key: `crm_offer_${o.id}`, transfer_lookup_key: true, metadata: { offer_id: o.id },
          }, { idempotencyKey: `crm-price-${o.id}-${product.id}-${amount}-${rec ? rec.interval_count : 0}` });
          // aceeași cheie de idempotență în 24 h (ex. prețul revine la o sumă de ieri) întoarce prețul creat atunci,
          // care între timp poate fi arhivat: îl reactivăm, altfel checkout-ul l-ar refuza (preț inactiv)
          if (created.id !== price?.id) await stripe.prices.update(created.id, { active: true });
          if (price?.id && price.active && price.id !== created.id) await stripe.prices.update(price.id, { active: false });
          price = created;
          r.action = r.action === 'creat' ? 'creat' : 'preț nou';
        }
        r.price_id = price.id;
        await rpc(db, 'stripe_save_offer_ids', { offer_id: o.id, product_id: product.id, price_id: price.id });
      } catch (e) {
        log(`stripe-sync-products: ${o.id}: ${errText(e)}`);
        r.action = 'eroare';
      }
      results.push(r);
    }
    const key = deps.env('STRIPE_SECRET_KEY') ?? '';
    return { dry_run: dryRun, mode: /_live_/.test(key) ? 'live' : 'test', results };
  });
}

const idOfP = (x: Any) => (typeof x === 'string' ? x : x?.id);
