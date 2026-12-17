// bunny-import — doar pentru adminii CRM: mută videourile din Wix în Bunny Stream (Bunny le descarcă singur de la Wix,
// nimic nu trece prin funcție) și ține evidența în media_files (bunny_video_id, bunny_status).
//
// Cerere:  POST { "action"?: "setup" | "import" | "status" | "refresh", "limit"?: 1–25, "retry"?: true }
//          Authorization: Bearer <tokenul adminului logat în CRM>
//   setup  : cu cheia de CONT (secretul BUNNY_API_KEY) găsește sau creează biblioteca „Romina - Lectii”, îi pornește
//            Token Authentication, oprește MP4 / redarea directă, blochează cererile fără referrer și adaugă domeniile
//            portalului (vezi _shared/bunny-account.ts). Salvează id-ul bibliotecii, cheia ei API și cheia de semnare
//            în public.bunny_config (doar service_role). Idempotent: se poate apăsa de câte ori e nevoie.
//            Răspunsul NU conține chei: doar id-ul, numele, referrerii, setările confirmate și ce lipsește.
//   import  (implicit): ia până la `limit` videouri neimportate și le trimite la Bunny (fetch după adresa din Wix).
//           retry = true reia și videourile cu eroare (a doua oară cu varianta 720p, dacă originalul a eșuat).
//   refresh: întreabă Bunny de starea videourilor trimise care nu sunt încă gata (cel mult 25 pe apel).
//   status : doar numerele din baza de date (nu apelează Bunny).
// Răspuns: 200 { ok: true, action, results?: [{ id, name, result, status }], counts: { videos, lessons, errors } }
//
// Idempotent și reluabil: un video se rezervă în baza de date înainte de trimitere (bunny_import_claim, fără dubluri
// la două importuri simultane), iar înainte de orice trimitere se caută în Bunny un video cu același titlu
// (titlul conține id-ul fișierului din Wix). Dacă funcția se oprește la jumătate, la rularea următoare videoul e găsit
// în Bunny și doar se leagă; nu se trimite a doua oară. Se poate apăsa butonul din CRM de câte ori e nevoie.
import { type Any, bearer, browserEndpoint, type Deps, errText, HttpError, readJsonBody, rpc, serviceClient, userClient } from '../_shared/stripe-common.ts';
import { bunnyApi, type Fetch, loadBunnyConfig, mapStatus, VIDEO_MSG } from '../_shared/bunny.ts';
import { bunnyAccount } from '../_shared/bunny-account.ts';

export const MAX_LIMIT = 25;
export const DEFAULT_LIMIT = 5;

export type ImportDeps = Omit<Deps, 'makeStripe'> & { fetch?: Fetch };
const noStripe = (): never => {
  throw new Error('fără Stripe');
};

// titlul din Bunny: numele fișierului + id-ul Wix (unic), ca reluarea să găsească videoul deja trimis
// (fără caractere de control: se păstrează doar caracterele de la spațiu în sus)
export const videoTitle = (name: unknown, id: string): string =>
  `${Array.from(String(name ?? ''), (c) => (c < ' ' ? ' ' : c)).join('').trim().slice(0, 150) || 'video'} [wix:${id}]`;

const authFail = (e: unknown) => /HTTP (401|403)\b/.test(String((e as Any)?.message ?? ''));

export function makeHandler(deps: ImportDeps): (req: Request) => Promise<Response> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const base: Deps = { ...deps, makeStripe: noStripe };
  const fetchFn: Fetch = deps.fetch ?? ((u, i) => fetch(u, i));
  return browserEndpoint(base, 'bunny-import', ['POST'], async (req) => {
    const body = await readJsonBody(req, 1024);
    const action = body.action === undefined ? 'import' : body.action;
    if (action !== 'import' && action !== 'status' && action !== 'refresh' && action !== 'setup') throw new HttpError(400, 'bad_request', 'Acțiune necunoscută.');
    const limit = body.limit === undefined ? DEFAULT_LIMIT : Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new HttpError(400, 'bad_request', `Numărul de videouri pe pas trebuie să fie între 1 și ${MAX_LIMIT}.`);
    const retry = body.retry === true;

    // 1. cine cheamă: un admin CRM, verificat cu tokenul lui (ca stripe-sync-products / parent-access)
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Trebuie să fii autentificat în CRM ca administrator.');
    const uc = userClient(base, token);
    const { data: u, error: uErr } = await uc.auth.getUser(token);
    if (uErr || !u?.user) throw new HttpError(401, 'unauthenticated', 'Sesiunea a expirat. Autentifică-te din nou în CRM.');
    const { data: isAdmin, error: aErr } = await uc.rpc('is_crm_admin');
    if (aErr || isAdmin !== true) throw new HttpError(403, 'forbidden', 'Doar administratorii CRM pot importa videourile.');

    const db = serviceClient(base);
    const counts = async () => (await rpc(db, 'bunny_import_status', {})) ?? {};
    if (action === 'status') return { action, counts: await counts() };

    if (action === 'setup') {
      const accountKey = (deps.env('BUNNY_API_KEY') ?? '').trim();
      if (!accountKey) throw new HttpError(500, 'config', 'Lipsește cheia Bunny: pune BUNNY_API_KEY în Supabase → Edge Functions → Secrets.');
      let lib;
      try {
        lib = await bunnyAccount(fetchFn, accountKey).ensureLibrary();
      } catch (e) {
        log(`bunny-import: setup: ${errText(e)}`);
        if (authFail(e)) throw new HttpError(502, 'bunny_auth', 'Bunny nu acceptă cheia. BUNNY_API_KEY trebuie să fie cheia API a CONTULUI (Account → API key).');
        throw new HttpError(502, 'bunny', 'Bunny nu a putut crea sau configura biblioteca. Încearcă din nou peste câteva minute.');
      }
      await rpc(db, 'bunny_config_save', {
        library_id: lib.id, library_name: lib.name, library_api_key: lib.apiKey || null, token_key: lib.tokenKey || null,
        settings: { ...lib.settings, referrers: lib.referrers },
      });
      const missing = [!lib.apiKey && 'library_api_key', !lib.tokenKey && 'token_key'].filter(Boolean);
      if (missing.length) log(`bunny-import: setup: biblioteca ${lib.id} fără ${missing.join(', ')}`);
      return {
        action,
        library: { id: lib.id, name: lib.name, created: lib.created, referrers: lib.referrers, settings: lib.settings },
        missing,
        message: missing.length
          ? `Biblioteca există, dar Bunny nu a întors ${missing.includes('token_key') ? 'cheia de semnare (Token Authentication Key)' : 'cheia API a bibliotecii'}. Vezi docs/bunny.md, „De verificat”.`
          : lib.created ? 'Biblioteca a fost creată și configurată.' : 'Biblioteca era deja creată; setările sunt la zi.',
        counts: await counts(),
      };
    }

    if (action === 'refresh' && !deps.env('BUNNY_LIBRARY_ID')) {
      const c0 = await counts();
      if (c0?.config?.ready !== true) return { action, results: [], counts: c0 };   // neconfigurat: doar numerele, fără Bunny
    }
    const cfg = await loadBunnyConfig(deps.env, db, ['api']);
    const api = bunnyApi(fetchFn, cfg.libraryId, cfg.apiKey);
    const save = (p: Record<string, unknown>) => rpc(db, 'bunny_import_save', p);
    const results: Any[] = [];

    if (action === 'refresh') {
      const rows: Any[] = (await rpc(db, 'bunny_import_pending', { limit: MAX_LIMIT })) ?? [];
      for (const r of rows) {
        try {
          const v = await api.getVideo(String(r.video_id));
          const status = v ? mapStatus(v.status) : 'error';
          await save({ id: r.id, status, error: v ? null : 'Videoul nu mai există în Bunny.' });
          results.push({ id: r.id, result: 'actualizat', status });
        } catch (e) {
          if (authFail(e)) throw new HttpError(502, 'bunny_auth', 'Bunny nu acceptă cheia API. Verifică BUNNY_API_KEY și BUNNY_LIBRARY_ID.');
          log(`bunny-import: starea pentru ${r.id}: ${errText(e)}`);
          results.push({ id: r.id, result: 'neactualizat', status: null });
        }
      }
      return { action, results, counts: await counts() };
    }

    // import
    const rows: Any[] = (await rpc(db, 'bunny_import_claim', { limit, retry })) ?? [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const id = String(r.id);
      const title = videoTitle(r.name, id);
      let url: string | null = null;
      try {
        const existing = await api.findByTitle(title, id);
        if (existing) {
          const status = mapStatus(existing.status);
          await save({ id, video_id: existing.guid, status });
          results.push({ id, name: r.name, result: 'legat', status });
          continue;
        }
        // a doua încercare după o eroare cu originalul: varianta 720p (dacă există)
        url = r.prev_status === 'error' && r.alt_url && r.prev_url === r.url ? r.alt_url : (r.url || r.alt_url || null);
        if (!url) {
          await save({ id, status: 'error', error: 'Fișierul nu are o adresă Wix.' });
          results.push({ id, name: r.name, result: 'eroare', status: 'error' });
          continue;
        }
        let guid = await api.fetchFromUrl(url, title);
        if (!guid) guid = (await api.findByTitle(title, id))?.guid ?? null;   // răspunsul fără id: îl găsim după titlu
        await save({ id, video_id: guid, status: 'queued', source_url: url });
        results.push({ id, name: r.name, result: 'trimis', status: 'queued' });
      } catch (e) {
        if (authFail(e)) {
          // cheie greșită: nu marcăm nimic ca eroare; videourile rezervate rămân „queued” fără GUID și se reiau peste 30 de minute
          log(`bunny-import: Bunny a refuzat cheia (${errText(e)})`);
          throw new HttpError(502, 'bunny_auth', 'Bunny nu acceptă cheia API. Verifică BUNNY_API_KEY și BUNNY_LIBRARY_ID.');
        }
        log(`bunny-import: ${id}: ${errText(e)}`);
        await save({ id, status: 'error', error: errText(e).slice(0, 200) || VIDEO_MSG.bunny, source_url: url });
        results.push({ id, name: r.name, result: 'eroare', status: 'error' });
      }
    }
    return { action, results, counts: await counts() };
  });
}
