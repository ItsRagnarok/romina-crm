// stripe-portal — „Gestionează abonamentul”: deschide Stripe Customer Portal pentru familia părintelui logat
// (schimbă cardul, vede facturile, anulează abonamentul).
//
// Cerere:  POST {}   cu Authorization: Bearer <tokenul părintelui din portal.html>
// Răspuns: 200 { ok: true, url }   |   401 fără cont de portal valid   |   404 familia nu are încă plăți online
// Clientul Stripe vine din members.stripe_customer_id (scris de webhook), nu din cerere.
import { bearer, browserEndpoint, type Deps, HttpError, MSG, portalParent, readJsonBody, serviceClient, stripeClient } from '../_shared/stripe-common.ts';

export const RETURN_PATH = '/portal.html';

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  return browserEndpoint(deps, 'stripe-portal', ['POST'], async (req, origin) => {
    await readJsonBody(req, 1024);
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'unauthenticated', MSG.login);
    const stripe = stripeClient(deps);
    const db = serviceClient(deps);
    const parent = await portalParent(deps, token, db);
    if (!parent) throw new HttpError(401, 'unauthenticated', MSG.login);
    if (!parent.stripe_customer_id) {
      throw new HttpError(404, 'no_customer', 'Nu ai încă un abonament plătit online. Pentru abonamentele mai vechi, scrie-i Rominei.');
    }
    const session = await stripe.billingPortal.sessions.create({
      customer: parent.stripe_customer_id,
      return_url: `${origin}${RETURN_PATH}`,
      locale: 'ro',
    });
    if (!session?.url) throw new HttpError(502, 'stripe', MSG.server);
    return { url: session.url };
  });
}
