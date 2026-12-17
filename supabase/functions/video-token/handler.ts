// video-token — linkul de redare (semnat, 2 ore) pentru un video din Bunny Stream.
//
// Două feluri de cerere (exact unul dintre câmpuri):
//   POST { "lesson_id": "<program_lessons.id>" }  Authorization: Bearer <tokenul părintelui logat în portal>
//   POST { "media_id":  "<media_files.id>" }      Authorization: Bearer <tokenul adminului logat în CRM>
// Răspuns: 200 { ok: true, embed_url, expires_in }        (embed_url = iframe.mediadelivery.net/embed/…?token=…&expires=…)
//          4xx/5xx { ok: false, code, error }              code: unauthenticated | no_access | forbidden | not_found |
//                                                                 no_video | processing | …
//   processing (409) = videoul e în Bunny, dar încă se procesează (media_files.bunny_status ≠ 'ready'): portalul rămâne
//   pe varianta de acum, CRM-ul scrie „Se procesează în Bunny”. Starea o actualizează bunny-import (Verifică starea).
//
// Siguranță:
//   * Origine obligatorie din ALLOWED_ORIGINS (ca funcțiile Stripe); doar POST; corp JSON mic.
//   * lesson_id: dreptul îl decide BAZA DE DATE, cu tokenul părintelui: rpc portal_lesson_video rulează ca el (auth.uid()),
//     deci familia și accesul la program vin din my_member_id() / my_program_access(), aceleași reguli ca portal_lesson.
//     Cererea nu conține niciun id de familie. Clientul service_role e folosit DOAR după ce accesul a fost confirmat:
//     pentru starea videoului (media_files.bunny_status) și configurarea Bunny (rpc bunny_config_get); cheile nu ies din funcție.
//   * media_id: doar adminii CRM (rpc is_crm_admin cu tokenul LUI, ca bunny-import / parent-access); fișierul se citește
//     tot cu tokenul adminului (RLS „admin full access” pe media_files).
//   * Linkul e semnat cu cheia de semnare a bibliotecii (din bunny_config sau secretul BUNNY_TOKEN_KEY) și expiră după LINK_SECONDS: destul
//     pentru o lecție, inutil dacă e trimis altcuiva. Bunny refuză redarea fără token valid (Token Authentication
//     pornit în bibliotecă) și de pe alte domenii (Allowed Domains). MP4 fallback oprit = nimic de descărcat.
import { type Any, bearer, browserEndpoint, type Deps, HttpError, readJsonBody, serviceClient, userClient } from '../_shared/stripe-common.ts';
import { GUID_RE, loadBunnyConfig, signedEmbedUrl, VIDEO_MSG } from '../_shared/bunny.ts';

export const LINK_SECONDS = 2 * 60 * 60;
export const ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
export const LESSON_ID_RE = ID_RE;

export type VideoDeps = Omit<Deps, 'makeStripe'>;
const noStripe = (): never => {
  throw new Error('fără Stripe');
};

export function makeHandler(deps: VideoDeps): (req: Request) => Promise<Response> {
  const now = deps.now ?? (() => Date.now());
  const base: Deps = { ...deps, makeStripe: noStripe };
  return browserEndpoint(base, 'video-token', ['POST'], async (req) => {
    const body = await readJsonBody(req, 1024);
    const has = (k: string) => body[k] !== undefined && body[k] !== null && body[k] !== '';
    if (has('lesson_id') === has('media_id')) throw new HttpError(400, 'bad_request', 'Cererea nu e validă.');
    const isMedia = has('media_id');
    const id = typeof body[isMedia ? 'media_id' : 'lesson_id'] === 'string' ? String(body[isMedia ? 'media_id' : 'lesson_id']).trim() : '';
    if (!ID_RE.test(id)) throw new HttpError(400, 'bad_request', isMedia ? 'Fișierul nu e valid.' : 'Lecția nu e validă.');

    const token = bearer(req);
    const anonKey = deps.env('SUPABASE_ANON_KEY') || deps.env('SUPABASE_PUBLISHABLE_KEY') || '';
    const who = isMedia ? 'în CRM ca administrator' : 'în portal';
    if (!token || token === anonKey) throw new HttpError(401, 'unauthenticated', `Trebuie să fii autentificat ${who}.`);
    if (!deps.env('SUPABASE_URL') || !anonKey) throw new HttpError(500, 'config', VIDEO_MSG.config);

    const uc = userClient(base, token);
    let user = null;
    try {
      const { data, error } = await uc.auth.getUser(token);
      if (!error) user = data?.user ?? null;
    } catch { user = null; }
    if (!user) throw new HttpError(401, 'unauthenticated', isMedia ? 'Sesiunea a expirat. Autentifică-te din nou în CRM.' : 'Sesiunea a expirat. Intră din nou în portal.');

    const videoId = isMedia ? await adminMediaVideo(uc, id) : await parentLessonVideo(uc, serviceClient(base), id);

    const { libraryId, tokenKey } = await loadBunnyConfig(deps.env, serviceClient(base), ['token']);
    const expires = Math.floor(now() / 1000) + LINK_SECONDS;
    const embed_url = await signedEmbedUrl(libraryId, tokenKey, videoId, expires);
    return { embed_url, expires_in: LINK_SECONDS };
  });
}

const PROCESSING = 'Videoul se procesează încă în Bunny. Încearcă din nou puțin mai târziu.';
const isReady = (status: unknown) => status === 'ready';

// părintele: dreptul și GUID-ul din rpc portal_lesson_video (cu tokenul lui); apoi starea fișierului din media_files
// (service_role, doar după ce accesul e confirmat). Un GUID pus direct pe lecție (fără rând în media_files) se redă.
async function parentLessonVideo(uc: Any, db: Any, lessonId: string): Promise<string> {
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
  const st = await db.from('media_files').select('bunny_status').eq('bunny_video_id', videoId).limit(1);
  if (st.error) throw new Error(`media_files: ${st.error.message ?? st.error}`);
  const row = Array.isArray(st.data) ? st.data[0] : null;
  if (row && !isReady(row.bunny_status)) throw new HttpError(409, 'processing', PROCESSING);
  return videoId;
}

// adminul CRM: is_crm_admin cu tokenul lui, apoi fișierul (RLS admin) → GUID-ul din Bunny, doar dacă e gata
async function adminMediaVideo(uc: Any, mediaId: string): Promise<string> {
  const { data: isAdmin, error: aErr } = await uc.rpc('is_crm_admin');
  if (aErr || isAdmin !== true) throw new HttpError(403, 'forbidden', 'Doar administratorii CRM pot vedea videourile din bibliotecă.');
  const { data, error } = await uc.from('media_files').select('id,media_type,bunny_video_id,bunny_status').eq('id', mediaId).limit(1);
  if (error) throw new Error(`media_files: ${error.message ?? error}`);
  const f = Array.isArray(data) ? data[0] : null;
  if (!f || f.media_type !== 'VIDEO') throw new HttpError(404, 'not_found', 'Fișierul video nu există.');
  const videoId = String(f.bunny_video_id ?? '');
  if (!videoId || f.bunny_status === 'error') throw new HttpError(404, 'no_video', 'Videoul nu e încă în Bunny.');
  if (!GUID_RE.test(videoId)) throw new Error('media_files: GUID invalid');
  if (!isReady(f.bunny_status)) throw new HttpError(409, 'processing', PROCESSING);
  return videoId;
}
