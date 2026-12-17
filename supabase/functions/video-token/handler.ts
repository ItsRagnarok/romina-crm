// video-token — linkul de redare (semnat, 2 ore) pentru videoul unei lecții, doar pentru părintele cu acces la program.
//
// Cerere:  POST { "lesson_id": "<program_lessons.id>" }   Authorization: Bearer <tokenul părintelui logat în portal>
// Răspuns: 200 { ok: true, embed_url, expires_in }        (embed_url = iframe.mediadelivery.net/embed/…?token=…&expires=…)
//          4xx/5xx { ok: false, code, error }              code: unauthenticated | no_access | not_found | no_video | …
//
// Siguranță:
//   * Origine obligatorie din ALLOWED_ORIGINS (ca funcțiile Stripe); doar POST; corp JSON mic.
//   * Dreptul îl decide BAZA DE DATE, cu tokenul părintelui: rpc portal_lesson_video rulează ca el (auth.uid()),
//     deci familia și accesul la program vin din my_member_id() / my_program_access(), aceleași reguli ca portal_lesson.
//     Cererea nu conține niciun id de familie. Clientul service_role e folosit DOAR pentru a citi configurarea Bunny
//     (public.bunny_config, rpc bunny_config_get), după ce accesul a fost confirmat; cheile nu ies din funcție.
//   * Linkul e semnat cu cheia de semnare a bibliotecii (din bunny_config sau secretul BUNNY_TOKEN_KEY) și expiră după LINK_SECONDS: destul
//     pentru o lecție, inutil dacă e trimis altcuiva. Bunny refuză redarea fără token valid (Token Authentication
//     pornit în bibliotecă) și de pe alte domenii (Allowed Domains). MP4 fallback oprit = nimic de descărcat.
import { bearer, browserEndpoint, type Deps, HttpError, readJsonBody, serviceClient, userClient } from '../_shared/stripe-common.ts';
import { GUID_RE, loadBunnyConfig, signedEmbedUrl, VIDEO_MSG } from '../_shared/bunny.ts';

export const LINK_SECONDS = 2 * 60 * 60;
export const LESSON_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

export type VideoDeps = Omit<Deps, 'makeStripe'>;
const noStripe = (): never => {
  throw new Error('fără Stripe');
};

export function makeHandler(deps: VideoDeps): (req: Request) => Promise<Response> {
  const now = deps.now ?? (() => Date.now());
  const base: Deps = { ...deps, makeStripe: noStripe };
  return browserEndpoint(base, 'video-token', ['POST'], async (req) => {
    const body = await readJsonBody(req, 1024);
    const lessonId = typeof body.lesson_id === 'string' ? body.lesson_id.trim() : '';
    if (!LESSON_ID_RE.test(lessonId)) throw new HttpError(400, 'bad_request', 'Lecția nu e validă.');

    const token = bearer(req);
    const anonKey = deps.env('SUPABASE_ANON_KEY') || deps.env('SUPABASE_PUBLISHABLE_KEY') || '';
    if (!token || token === anonKey) throw new HttpError(401, 'unauthenticated', 'Trebuie să fii autentificat în portal.');
    if (!deps.env('SUPABASE_URL') || !anonKey) throw new HttpError(500, 'config', VIDEO_MSG.config);

    const uc = userClient(base, token);
    let user = null;
    try {
      const { data, error } = await uc.auth.getUser(token);
      if (!error) user = data?.user ?? null;
    } catch { user = null; }
    if (!user) throw new HttpError(401, 'unauthenticated', 'Sesiunea a expirat. Intră din nou în portal.');

    const { data, error } = await uc.rpc('portal_lesson_video', { p: { lesson_id: lessonId } });
    if (error) throw new Error(`rpc portal_lesson_video: ${error.message ?? error}`);
    switch (data?.status) {
      case 'ok':
        break;
      case 'no_account':
      case 'no_access':
        throw new HttpError(403, 'no_access', 'Accesul la program nu e activ. Pentru reînnoire, scrie-i Rominei.');
      case 'not_found':
        throw new HttpError(404, 'not_found', 'Lecția nu există.');
      case 'no_video':
        throw new HttpError(404, 'no_video', 'Lecția nu are încă video pe platforma nouă.');
      default:
        throw new Error('portal_lesson_video: răspuns neașteptat');
    }
    const videoId = String(data.video_id ?? '');
    if (!GUID_RE.test(videoId)) throw new Error('portal_lesson_video: GUID invalid');

    const { libraryId, tokenKey } = await loadBunnyConfig(deps.env, serviceClient(base), ['token']);
    const expires = Math.floor(now() / 1000) + LINK_SECONDS;
    const embed_url = await signedEmbedUrl(libraryId, tokenKey, videoId, expires);
    return { embed_url, expires_in: LINK_SECONDS };
  });
}
