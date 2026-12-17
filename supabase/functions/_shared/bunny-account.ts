// Contul Bunny (api.bunny.net), folosit DOAR de bunny-import → acțiunea „setup”: găsește sau creează biblioteca video
// a portalului și o configurează. Cheia: secretul BUNNY_API_KEY = cheia API a CONTULUI (header AccessKey).
// Fără nimic specific Deno: se testează și cu Node.
//
// ATENȚIE — de verificat pe contul real (API-ul Bunny nu a putut fi citit din mediul în care s-a scris codul).
// Toate numele de mai jos sunt aici, într-un singur loc:
//   GET  {ACCOUNT}/videolibrary                      → listă (array sau {Items: [...]}) de biblioteci, câmpuri PascalCase
//   POST {ACCOUNT}/videolibrary                      body {Name, ReplicationRegions: []} → biblioteca nouă
//   GET  {ACCOUNT}/videolibrary/{id}                 → {Id, Name, ApiKey, PullZoneId, AllowedReferrers, …}
//   POST {ACCOUNT}/videolibrary/{id}                 body cu setările de mai jos (SETTINGS)
//   POST {ACCOUNT}/videolibrary/{id}/addAllowedReferrer  body {Hostname}
//   GET  {ACCOUNT}/pullzone/{PullZoneId}             → ZoneSecurityKey (rezervă pentru cheia de semnare)
// Cheia de semnare a linkurilor (Token Authentication) se caută în TOKEN_KEY_FIELDS pe bibliotecă, apoi ca
// ZoneSecurityKey pe pull zone-ul bibliotecii. Dacă nu se găsește, setup raportează clar „token_key lipsă”.
import { type Any } from './stripe-common.ts';
import { type Fetch, LIBRARY_RE } from './bunny.ts';

export const BUNNY_ACCOUNT_API = 'https://api.bunny.net';
export const LIBRARY_NAME = 'Romina - Lectii';
export const ALLOWED_REFERRERS = ['romina-crm.vercel.app', 'parintisicopiide10.com'];
// setările trimise la actualizarea bibliotecii (nume de verificat):
//   PlayerTokenAuthenticationEnabled = linkurile iframe cer token semnat (embed view token authentication)
//   EnableTokenAuthentication        = token pe CDN (segmentele video); playerul Bunny îl gestionează singur
//   EnableMP4Fallback false + AllowDirectPlay false = fără fișier .mp4 / redare directă
//   BlockNoneReferrer                = refuză cererile fără referrer (pe lângă AllowedReferrers)
export const SETTINGS = {
  PlayerTokenAuthenticationEnabled: true,
  EnableTokenAuthentication: true,
  EnableMP4Fallback: false,
  AllowDirectPlay: false,
  BlockNoneReferrer: true,
};
export const TOKEN_KEY_FIELDS = ['SecurityKey', 'TokenAuthenticationKey', 'TokenSecurityKey', 'ZoneSecurityKey'];

export type LibraryInfo = {
  id: string;
  name: string;
  apiKey: string;
  tokenKey: string;
  referrers: string[];
  settings: Record<string, unknown>;   // valorile citite înapoi pentru câmpurile din SETTINGS (fără chei)
};

const str = (x: unknown): string => (typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '');
const list = (d: Any): Any[] => (Array.isArray(d) ? d : Array.isArray(d?.Items) ? d.Items : Array.isArray(d?.items) ? d.items : []);
const referrersOf = (lib: Any): string[] =>
  (Array.isArray(lib?.AllowedReferrers) ? lib.AllowedReferrers : typeof lib?.AllowedReferrers === 'string' ? lib.AllowedReferrers.split(',') : [])
    .map((h: unknown) => str(h).toLowerCase()).filter(Boolean);

export function bunnyAccount(fetchFn: Fetch, accountKey: string) {
  const call = async (path: string, init: RequestInit = {}): Promise<Any> => {
    let r: Response;
    try {
      r = await fetchFn(BUNNY_ACCOUNT_API + path, {
        ...init,
        headers: { AccessKey: accountKey, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      });
    } catch {
      throw new Error('Bunny: fără răspuns');
    }
    if (!r.ok) throw new Error(`Bunny: HTTP ${r.status}`);
    const t = await r.text();
    try { return t ? JSON.parse(t) : {}; } catch { return {}; }
  };
  const getLibrary = (id: string): Promise<Any> => call(`/videolibrary/${id}`);

  // cheia de semnare: pe bibliotecă, altfel pe pull zone-ul ei
  async function tokenKeyOf(lib: Any): Promise<string> {
    for (const f of TOKEN_KEY_FIELDS) if (str(lib?.[f])) return str(lib[f]);
    const pz = str(lib?.PullZoneId);
    if (/^\d{1,12}$/.test(pz)) {
      try {
        const z = await call(`/pullzone/${pz}`);
        for (const f of TOKEN_KEY_FIELDS) if (str(z?.[f])) return str(z[f]);
      } catch { /* raportat ca lipsă */ }
    }
    return '';
  }

  return {
    // Idempotent: găsește biblioteca după nume (sau o creează), îi pune setările și referrerii lipsă, o citește înapoi.
    async ensureLibrary(name = LIBRARY_NAME): Promise<LibraryInfo & { created: boolean }> {
      const libs = list(await call('/videolibrary?page=1&perPage=1000'));
      let lib = libs.find((l) => str(l?.Name) === name) ?? null;
      let created = false;
      if (!lib) {
        lib = await call('/videolibrary', { method: 'POST', body: JSON.stringify({ Name: name, ReplicationRegions: [] }) });
        created = true;
      }
      const id = str(lib?.Id ?? lib?.id);
      if (!LIBRARY_RE.test(id)) throw new Error('Bunny: biblioteca nu are Id');
      await call(`/videolibrary/${id}`, { method: 'POST', body: JSON.stringify(SETTINGS) });
      const have = referrersOf(await getLibrary(id));
      for (const host of ALLOWED_REFERRERS) {
        if (!have.includes(host)) await call(`/videolibrary/${id}/addAllowedReferrer`, { method: 'POST', body: JSON.stringify({ Hostname: host }) });
      }
      const fresh = await getLibrary(id);
      const settings: Record<string, unknown> = {};
      for (const k of Object.keys(SETTINGS)) settings[k] = fresh?.[k] ?? null;
      return {
        id, created,
        name: str(fresh?.Name) || name,
        apiKey: str(fresh?.ApiKey),
        tokenKey: await tokenKeyOf(fresh),
        referrers: referrersOf(fresh),
        settings,
      };
    },
  };
}
