// stripe-checkout-status — pagina de succes după plata unui ebook (fără furnizor de email).
//
// Cerere:  GET ?session_id=cs_...               → starea: { ok, paid, offer_name, file, downloads_left }
//          GET ?session_id=cs_...&download=1    → în plus { url, expires_in }: link semnat (10 minute) spre PDF
// Siguranță:
//   * session_id (lung, aleator, primit de la Stripe în adresa de întoarcere) e verificat DIRECT cu Stripe:
//     sesiune creată de CRM, mode payment, payment_status = paid, nu mai veche de MAX_AGE_DAYS.
//   * Plata se înregistrează (idempotent, aceleași date ca webhook-ul), apoi o descărcare consumă una din
//     MAX_DOWNLOADS pe cumpărare (contorul e în payments). O plată rambursată integral nu mai primește link.
//   * Linkul e semnat pentru bucketul privat wix-media, valabil LINK_SECONDS; fișierul e cel legat de ebook
//     (media_files.offer_id). Origine obligatorie din ALLOWED_ORIGINS.
import { browserEndpoint, type Deps, HttpError, MSG, rpc, serviceClient, SESSION_ID_RE, stripeClient } from '../_shared/stripe-common.ts';
import { ebookPaymentFromSession } from '../_shared/stripe-records.ts';

export const MAX_DOWNLOADS = 5;
export const LINK_SECONDS = 600;
export const MAX_AGE_DAYS = 30;
export const BUCKET = 'wix-media';

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  const now = deps.now ?? (() => Date.now());
  return browserEndpoint(deps, 'stripe-checkout-status', ['GET'], async (req) => {
    const u = new URL(req.url);
    const sessionId = u.searchParams.get('session_id') ?? '';
    const wantsFile = u.searchParams.get('download') === '1';
    if (!SESSION_ID_RE.test(sessionId)) throw new HttpError(400, 'bad_request', 'Linkul nu este valid.');

    const stripe = stripeClient(deps);
    let s: Record<string, unknown> & { metadata?: Record<string, string> | null };
    try {
      s = await stripe.checkout.sessions.retrieve(sessionId);
    } catch {
      throw new HttpError(404, 'not_found', 'Nu am găsit această plată.');
    }
    if (!s || s.id !== sessionId || s.mode !== 'payment' || !s.metadata?.offer_id) {
      throw new HttpError(404, 'not_found', 'Nu am găsit această plată.');
    }
    // no_payment_required = cod de reducere 100% (ex. AUGUST21): comanda e confirmată de Stripe fără plată
    if (s.payment_status !== 'paid' && s.payment_status !== 'no_payment_required') {
      return { paid: false, message: 'Plata nu este confirmată încă. Pagina se actualizează în câteva secunde.' };
    }
    if (now() / 1000 - Number(s.created) > MAX_AGE_DAYS * 86400) {
      throw new HttpError(410, 'expired', 'Linkul de descărcare a expirat. Scrie-i Rominei și îți trimite e-book-ul.');
    }

    const db = serviceClient(deps);
    await rpc(db, 'stripe_apply_payment', await ebookPaymentFromSession(stripe, s));
    const d = await rpc(db, 'stripe_claim_download', { session_id: sessionId, max: MAX_DOWNLOADS, count: wantsFile });
    const base = { paid: true, offer_name: d?.offer_name ?? '' };
    switch (d?.status) {
      case 'ok':
        break;
      case 'no_file':
        return { ...base, file: false, message: 'Plata a fost primită. Romina îți trimite e-book-ul în cel mai scurt timp.' };
      case 'refunded':
        throw new HttpError(410, 'refunded', 'Această plată a fost rambursată.');
      case 'limit':
        throw new HttpError(429, 'limit', 'Ai descărcat deja e-book-ul de numărul maxim de ori. Scrie-i Rominei dacă ai nevoie de el din nou.');
      default:
        throw new HttpError(500, 'server', MSG.server);
    }
    if (!wantsFile) return { ...base, file: true, downloads_left: d.left };

    const { data, error } = await db.storage.from(BUCKET).createSignedUrl(d.storage_path, LINK_SECONDS, { download: d.file_name || true });
    if (error || !data?.signedUrl) throw new HttpError(500, 'server', MSG.server);
    return { ...base, file: true, downloads_left: d.left, url: data.signedUrl, expires_in: LINK_SECONDS };
  });
}
