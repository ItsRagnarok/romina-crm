// Ajutoare pentru Bunny Stream (video-token și bunny-import). Tot ce ține de API-ul Bunny e AICI, într-un singur loc,
// ca să poată fi corectat ușor dacă Bunny schimbă ceva. Fără nimic specific Deno: se testează și cu Node.
//
// Configurare:
//   * Secretul pus de proprietar (Supabase → Edge Functions → Secrets): DOAR BUNNY_API_KEY = cheia API a CONTULUI Bunny
//     (api.bunny.net). Cu ea, bunny-import (acțiunea setup, vezi bunny-account.ts) creează / găsește biblioteca și
//     salvează în tabelul public.bunny_config (doar service_role): id-ul bibliotecii, cheia API a bibliotecii
//     (pentru video.bunnycdn.com) și cheia de semnare a linkurilor.
//   * Opțional, secretele BUNNY_LIBRARY_ID, BUNNY_LIBRARY_API_KEY, BUNNY_TOKEN_KEY au prioritate față de tabel.
//
// API folosit (de verificat o dată ce există contul, vezi docs/bunny.md):
//   POST {API}/library/{lib}/videos/fetch        header AccessKey, body {url, title}  → Bunny descarcă singur fișierul
//   GET  {API}/library/{lib}/videos?search=…      → {items: [{guid, title, status}]}
//   GET  {API}/library/{lib}/videos/{guid}        → {guid, title, status}
//   Redare: {EMBED}/{lib}/{guid}?token=sha256_hex(BUNNY_TOKEN_KEY + guid + expires)&expires=<secunde unix>
import { type Any, type Env, HttpError } from './stripe-common.ts';

export const BUNNY_API = 'https://video.bunnycdn.com';
export const BUNNY_EMBED = 'https://iframe.mediadelivery.net/embed';
export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LIBRARY_RE = /^\d{1,12}$/;
export const VIDEO_MSG = {
  config: 'Videourile nu sunt configurate încă.',
  bunny: 'Serviciul video nu a răspuns. Încearcă din nou peste câteva minute.',
};

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type BunnyConfig = { libraryId: string; apiKey: string; tokenKey: string };

// Biblioteca folosită: secretele BUNNY_LIBRARY_ID / BUNNY_LIBRARY_API_KEY / BUNNY_TOKEN_KEY (dacă există), altfel
// rândul din public.bunny_config, citit cu clientul service_role (rpc bunny_config_get). `need` = ce chei îi trebuie
// funcției: 'api' = cheia bibliotecii (import), 'token' = cheia de semnare (video-token).
// Lipsă / format greșit → 500 generic 'config' (detaliul nu iese din funcție; cheile nu se întorc niciodată).
export async function loadBunnyConfig(env: Env, db: Any | null, need: ('api' | 'token')[]): Promise<BunnyConfig> {
  let libraryId = (env('BUNNY_LIBRARY_ID') ?? '').trim();
  let apiKey = (env('BUNNY_LIBRARY_API_KEY') ?? '').trim();
  let tokenKey = (env('BUNNY_TOKEN_KEY') ?? '').trim();
  const missing = !libraryId || (need.includes('api') && !apiKey) || (need.includes('token') && !tokenKey);
  if (missing && db) {
    const { data, error } = await db.rpc('bunny_config_get', { p: {} });
    if (error) throw new Error(`rpc bunny_config_get: ${error.message ?? error}`);
    const row = data ?? {};
    // cheile din secrete au prioritate doar pentru aceeași bibliotecă
    if (!libraryId) libraryId = String(row.library_id ?? '');
    if (libraryId === String(row.library_id ?? '')) {
      if (!apiKey) apiKey = String(row.library_api_key ?? '');
      if (!tokenKey) tokenKey = String(row.token_key ?? '');
    }
  }
  if (!LIBRARY_RE.test(libraryId)) throw new HttpError(500, 'config', VIDEO_MSG.config);
  if (need.includes('api') && !apiKey) throw new HttpError(500, 'config', VIDEO_MSG.config);
  if (need.includes('token') && !tokenKey) throw new HttpError(500, 'config', VIDEO_MSG.config);
  return { libraryId, apiKey, tokenKey };
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Adresa iframe-ului, semnată: valabilă până la `expires` (secunde unix). Fără cheie în adresă, doar hash-ul.
export async function signedEmbedUrl(libraryId: string, tokenKey: string, videoId: string, expires: number): Promise<string> {
  if (!LIBRARY_RE.test(libraryId) || !GUID_RE.test(videoId) || !Number.isInteger(expires) || expires <= 0) {
    throw new HttpError(500, 'config', VIDEO_MSG.config);
  }
  const token = await sha256Hex(tokenKey + videoId + String(expires));
  return `${BUNNY_EMBED}/${libraryId}/${videoId}?token=${token}&expires=${expires}`;
}

// Starea numerică din Bunny → starea noastră. 0 creat, 1 încărcat, 2 procesare, 3 transcodare, 4 gata,
// 5 eroare, 6 încărcare eșuată, 7/8 procesare „just in time” (se poate reda). Necunoscut = processing.
export function mapStatus(n: unknown): 'queued' | 'processing' | 'ready' | 'error' {
  switch (Number(n)) {
    case 0: case 1: return 'queued';
    case 4: case 7: case 8: return 'ready';
    case 5: case 6: return 'error';
    default: return 'processing';
  }
}

export type BunnyVideo = { guid: string; title: string; status: number };

const asVideo = (x: Any): BunnyVideo | null => {
  const guid = String(x?.guid ?? x?.id ?? x?.videoId ?? '').toLowerCase();
  return GUID_RE.test(guid) ? { guid, title: String(x?.title ?? ''), status: Number(x?.status ?? -1) } : null;
};

// Clientul API al bibliotecii. Orice răspuns ne-2xx devine o eroare cu doar codul HTTP (fără corpul răspunsului).
export function bunnyApi(fetchFn: Fetch, libraryId: string, apiKey: string) {
  const base = `${BUNNY_API}/library/${libraryId}`;
  const call = async (path: string, init: RequestInit = {}): Promise<Any> => {
    let r: Response;
    try {
      r = await fetchFn(base + path, {
        ...init,
        headers: { AccessKey: apiKey, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      });
    } catch {
      throw new Error('Bunny: fără răspuns');
    }
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Bunny: HTTP ${r.status}`);
    const t = await r.text();
    try { return t ? JSON.parse(t) : {}; } catch { return {}; }
  };
  return {
    // Bunny descarcă fișierul de la `url`. Întoarce GUID-ul dacă răspunsul îl conține (id / guid / videoId), altfel null.
    async fetchFromUrl(url: string, title: string): Promise<string | null> {
      const d = await call('/videos/fetch', { method: 'POST', body: JSON.stringify({ url, title }) });
      return asVideo(d)?.guid ?? null;
    },
    // Videoul cu exact acest titlu (căutarea Bunny poate fi aproximativă, deci filtrăm noi). Ignoră videourile în eroare.
    async findByTitle(title: string, search: string): Promise<BunnyVideo | null> {
      const d = await call(`/videos?page=1&itemsPerPage=100&search=${encodeURIComponent(search)}`);
      const items: Any[] = Array.isArray(d?.items) ? d.items : Array.isArray(d) ? d : [];
      const hits = items.map(asVideo).filter((v): v is BunnyVideo => !!v && v.title === title && mapStatus(v.status) !== 'error');
      return hits[0] ?? null;
    },
    async getVideo(guid: string): Promise<BunnyVideo | null> {
      if (!GUID_RE.test(guid)) return null;
      return asVideo(await call(`/videos/${guid}`));
    },
  };
}
