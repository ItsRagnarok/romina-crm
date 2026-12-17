// stripe-create-account — contul de portal al clientei, făcut chiar pe pagina de după plată (fără furnizor de email).
//
// Cerere:  POST { session_id: "cs_...", password: "..." }      (fără login: clienta abia a plătit)
// Răspuns: 200  { ok: true, created: true,  email }            → contul e gata, se poate loga în portal
//          200  { ok: true, created: false, exists: true, email } → avea deja cont: intră cu parola ei
//          4xx  { ok: false, code, error }                     (mesaj în română)
// Siguranță:
//   * session_id e verificat DIRECT cu Stripe: sesiune creată de CRM (metadata.offer_id), complete, plătită
//     (sau cod 100%), nu mai veche de MAX_AGE_HOURS. Nu se poate face cont fără o plată reală.
//   * Emailul contului e cel din plată (de la Stripe), nu din cerere. Familia se găsește / se creează cu aceeași
//     regulă ca webhook-ul (stripe_resolve_member) și trebuie să aibă exact acel email, o singură dată în members.
//   * Contul se creează O SINGURĂ DATĂ: dacă emailul are deja cont, nu se schimbă nimic (nici parola).
//     Emailurile din crm_admins nu primesc niciodată cont de portal pe aici.
//   * Legătura cont → familie: app_metadata { portal: 'parinte', member_id }, ca la parent-access.
//   * Parola nu se loghează și nu se întoarce.
import { browserEndpoint, type Deps, HttpError, idOf, MSG, readJsonBody, serviceClient, SESSION_ID_RE, stripeClient } from '../_shared/stripe-common.ts';

export const MAX_AGE_HOURS = 72;
export const MIN_PASSWORD = 8;
export const MAX_PASSWORD = 72;
const EMAIL_RE = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  const now = deps.now ?? (() => Date.now());
  return browserEndpoint(deps, 'stripe-create-account', ['POST'], async (req) => {
    const body = await readJsonBody(req);
    const sessionId = typeof body.session_id === 'string' ? body.session_id : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!SESSION_ID_RE.test(sessionId)) throw new HttpError(400, 'bad_request', 'Linkul nu este valid.');
    if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
      throw new HttpError(400, 'weak_password', `Parola trebuie să aibă între ${MIN_PASSWORD} și ${MAX_PASSWORD} de caractere.`);
    }

    const stripe = stripeClient(deps);
    // deno-lint-ignore no-explicit-any
    let s: any;
    try {
      s = await stripe.checkout.sessions.retrieve(sessionId);
    } catch {
      throw new HttpError(404, 'not_found', 'Nu am găsit această plată.');
    }
    if (!s || s.id !== sessionId || !s.metadata?.offer_id || s.metadata?.source !== 'crm') {
      throw new HttpError(404, 'not_found', 'Nu am găsit această plată.');
    }
    if (s.status !== 'complete' || (s.payment_status !== 'paid' && s.payment_status !== 'no_payment_required')) {
      throw new HttpError(409, 'not_paid', 'Plata nu este confirmată încă. Încearcă din nou peste un minut.');
    }
    if (now() / 1000 - Number(s.created) > MAX_AGE_HOURS * 3600) {
      throw new HttpError(410, 'expired', 'Linkul a expirat. Scrie-i Rominei și îți face ea contul.');
    }
    const email = String(s.customer_details?.email ?? s.customer_email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(409, 'no_email', 'Plata nu are o adresă de email. Scrie-i Rominei și îți face ea contul.');

    const db = serviceClient(deps);
    const admin = await db.from('crm_admins').select('email').eq('email', email).maybeSingle();
    if (admin.error) throw new HttpError(500, 'server', MSG.server);
    if (admin.data) throw new HttpError(409, 'admin_email', 'Adresa aceasta nu poate primi cont de portal.');

    const r = await db.rpc('stripe_resolve_member', {
      p: { member_id: s.metadata?.member_id ?? '', customer_id: idOf(s.customer) ?? '', email, name: s.metadata?.buyer_name ?? s.customer_details?.name ?? '' },
      p_create: true,
    });
    if (r.error) throw new HttpError(500, 'server', MSG.server);
    const memberId = r.data?.member_id;
    if (!memberId) throw new HttpError(500, 'server', MSG.server);

    const same = await db.from('members').select('id, email').ilike('email', email);
    if (same.error) throw new HttpError(500, 'server', MSG.server);
    const rows = (same.data ?? []).filter((m: { email: string }) => String(m.email ?? '').trim().toLowerCase() === email);
    if (rows.length !== 1 || rows[0].id !== memberId) {
      throw new HttpError(409, 'needs_admin', 'Contul tău trebuie făcut de Romina. Scrie-i și îl primești în cel mai scurt timp.');
    }

    const { error } = await db.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { portal: 'parinte', member_id: memberId },
    });
    if (error) {
      const msg = String(error.message ?? '').toLowerCase();
      if (error.status === 422 || msg.includes('already') || msg.includes('exists')) return { created: false, exists: true, email };
      if (msg.includes('password')) throw new HttpError(400, 'weak_password', 'Parola e prea simplă. Alege alta, mai lungă.');
      throw new HttpError(500, 'server', MSG.server);
    }
    return { created: true, email };
  });
}
