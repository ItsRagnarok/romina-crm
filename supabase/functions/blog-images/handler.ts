// blog-images — doar pentru adminii CRM: copiază pozele articolelor de blog de pe Wix (static.wixstatic.com, care
// dispare odată cu site-ul Wix) în bucketul public „blog” din Supabase Storage și rescrie adresele în blog_posts
// (cover_url + src-ul pozelor din HTML). Fără nimic specific Deno: se testează și cu Node.
//
// Cerere:  POST { "dry_run"?: true | false, "limit"?: 1–25 }   Authorization: Bearer <tokenul adminului logat în CRM>
//   dry_run (implicit TRUE): doar numără — ce poze sunt pe Wix, câte sunt deja în bucket, ce articole s-ar schimba.
//            Nu scrie nimic (nici în Storage, nici în baza de date).
//   dry_run false: copiază cel mult `limit` poze lipsă (implicit 10) și rescrie adresele pozelor care sunt deja
//            în bucket. Se apelează de mai multe ori până când `remaining` = 0.
// Răspuns: 200 { ok: true, dry_run, images: { total, in_bucket, copied, failed, remaining },
//                posts: { total, with_wix, changed }, results: [{ name, result, source? }] }
//
// De unde vine fiecare poză (în ordine; prima care merge):
//   1. Wix, varianta micșorată (cel mult 1600 px, calitate 85) — pozele originale au 2–3 MB, prea mari pentru listă.
//      Merge doar cât timp Wix mai servește pozele. (Formatul adresei Wix /v1/fit/... e de verificat pe viu.)
//   2. Copia originală din bucketul privat „wix-media” (făcută la import: media_files.storage_path).
//   3. Originalul de pe Wix.
// Se acceptă doar imagini (png, jpeg, webp, gif) de cel mult 15 MB.
//
// Idempotent: o poză deja în bucket (după numele de bază, orice extensie) nu se mai copiază; după rescriere, articolele
// nu mai au adrese Wix, deci o rulare nouă nu mai găsește nimic de făcut. Dacă funcția se oprește la jumătate, pozele
// copiate rămân în bucket și se leagă la rularea următoare.
import { type Any, bearer, browserEndpoint, type Deps, errText, HttpError, readJsonBody, serviceClient, userClient } from '../_shared/stripe-common.ts';

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
export type BlogImagesDeps = Omit<Deps, 'makeStripe'> & { fetch?: Fetch };

export const BUCKET = 'blog';
export const SOURCE_BUCKET = 'wix-media';
export const MAX_LIMIT = 25;
export const DEFAULT_LIMIT = 10;
export const MAX_BYTES = 15 * 1024 * 1024;
export const WIX_HOST = 'https://static.wixstatic.com/media/';
const TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

// adresele Wix: https://static.wixstatic.com/media/<nume>[/v1/...]; <nume> = ex. a7d068_e2cf…~mv2.png
const WIX_RE = /https:\/\/static\.wixstatic\.com\/media\/([A-Za-z0-9_~.-]{1,200})(?:\/[^"'\s<>()]*)?/g;
const NAME_RE = /^[A-Za-z0-9_~.-]{1,200}$/;

// numele din bucket, fără extensie: „a7d068_e2cf…~mv2.png” → „a7d068_e2cf…_mv2”
export const baseName = (name: string): string => name.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9_-]/g, '_');

// toate adresele Wix dintr-un text (cover_url sau HTML), ca [adresa completă, nume]
export function wixRefs(text: unknown): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const m of String(text ?? '').matchAll(WIX_RE)) if (NAME_RE.test(m[1]) && !/^\.+$/.test(m[1])) out.push([m[0], m[1]]);
  return out;
}

// înlocuiește fiecare adresă Wix pentru care avem o copie (map: nume → adresa publică nouă)
export function rewrite(text: string, map: Map<string, string>): string {
  return text.replace(WIX_RE, (full, name: string) => map.get(name) ?? full);
}

export const wixResized = (name: string): string =>
  `${WIX_HOST}${encodeURIComponent(name)}/v1/fit/w_1600,h_1600,q_85,enc_auto/${encodeURIComponent(name)}`;

export function makeHandler(deps: BlogImagesDeps): (req: Request) => Promise<Response> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const base: Deps = { ...deps, makeStripe: () => { throw new Error('fără Stripe'); } };
  const fetchFn: Fetch = deps.fetch ?? ((u, i) => fetch(u, i));

  // o poză de la o adresă: doar imagini, doar până la MAX_BYTES
  async function download(url: string): Promise<{ bytes: Uint8Array; type: string } | null> {
    let r: Response;
    try {
      r = await fetchFn(url, { headers: { Accept: 'image/webp,image/jpeg;q=0.9,image/png;q=0.8,image/gif;q=0.5' }, redirect: 'follow' });
    } catch {
      return null;
    }
    if (!r.ok) { await r.body?.cancel(); return null; }
    const type = (r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!TYPES[type] || Number(r.headers.get('content-length') ?? '0') > MAX_BYTES) { await r.body?.cancel(); return null; }
    const bytes = new Uint8Array(await r.arrayBuffer());
    return bytes.length > 0 && bytes.length <= MAX_BYTES ? { bytes, type } : null;
  }

  return browserEndpoint(base, 'blog-images', ['POST'], async (req) => {
    const body = await readJsonBody(req, 1024);
    if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') throw new HttpError(400, 'bad_request', '„dry_run” trebuie să fie true sau false.');
    const dryRun = body.dry_run !== false;
    const limit = body.limit === undefined ? DEFAULT_LIMIT : Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new HttpError(400, 'bad_request', `Numărul de poze pe pas trebuie să fie între 1 și ${MAX_LIMIT}.`);

    // 1. cine cheamă: un admin CRM, verificat cu tokenul lui (ca parent-access / bunny-import)
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Trebuie să fii autentificat în CRM ca administrator.');
    const uc = userClient(base, token);
    const { data: u, error: uErr } = await uc.auth.getUser(token);
    if (uErr || !u?.user) throw new HttpError(401, 'unauthenticated', 'Sesiunea a expirat. Autentifică-te din nou în CRM.');
    const { data: isAdmin, error: aErr } = await uc.rpc('is_crm_admin');
    if (aErr || isAdmin !== true) throw new HttpError(403, 'forbidden', 'Doar administratorii CRM pot muta pozele blogului.');

    const db = serviceClient(base);
    const publicBase = `${String(deps.env('SUPABASE_URL') ?? '').replace(/\/+$/, '')}/storage/v1/object/public/${BUCKET}/`;

    // 2. articolele și adresele Wix din ele
    const { data: posts, error: pErr } = await db.from('blog_posts').select('id,cover_url,html');
    if (pErr || !Array.isArray(posts)) throw new Error(`blog_posts: ${pErr?.message ?? 'fără date'}`);
    const names = new Set<string>();
    let withWix = 0;
    for (const p of posts) {
      const refs = [...wixRefs(p.cover_url), ...wixRefs(p.html)];
      if (refs.length) withWix++;
      for (const [, n] of refs) names.add(n);
    }

    // 3. ce e deja în bucket (după numele de bază, orice extensie)
    const { data: listed, error: lErr } = await db.storage.from(BUCKET).list('', { limit: 1000, sortBy: { column: 'name', order: 'asc' } });
    if (lErr) throw new HttpError(500, 'bucket', 'Bucketul „blog” nu există sau nu poate fi citit. Rulează întâi migrarea 20261217120000_public_blog.sql.');
    const inBucket = new Map<string, string>();      // nume de bază → numele fișierului din bucket
    for (const o of (listed ?? []) as Any[]) {
      const f = String(o?.name ?? '');
      if (f && !f.endsWith('/')) inBucket.set(f.replace(/\.[A-Za-z0-9]{1,5}$/, ''), f);
    }

    const results: Any[] = [];
    const map = new Map<string, string>();           // nume Wix → adresa publică
    const todo: string[] = [];
    for (const n of [...names].sort()) {
      const have = inBucket.get(baseName(n));
      if (have) { map.set(n, publicBase + have); results.push({ name: n, result: 'exista' }); }
      else todo.push(n);
    }

    // 4. copierea (nu în dry_run): cel mult `limit` poze pe apel
    let copied = 0, failed = 0;
    for (const n of todo) {
      if (dryRun || copied + failed >= limit) { results.push({ name: n, result: 'de_copiat' }); continue; }
      let got: { bytes: Uint8Array; type: string } | null = null;
      let source = '';
      got = await download(wixResized(n));
      if (got) source = 'wix-micsorat';
      if (!got) {
        const { data: mf } = await db.from('media_files').select('storage_path').eq('id', n).maybeSingle();
        const sp = typeof mf?.storage_path === 'string' ? mf.storage_path : '';
        if (sp) {
          const { data: blob, error: dErr } = await db.storage.from(SOURCE_BUCKET).download(sp);
          if (!dErr && blob) {
            const type = String(blob.type || '').split(';')[0].toLowerCase();
            const bytes = new Uint8Array(await blob.arrayBuffer());
            if (TYPES[type] && bytes.length > 0 && bytes.length <= MAX_BYTES) { got = { bytes, type }; source = 'wix-media'; }
          }
        }
      }
      if (!got) { got = await download(WIX_HOST + encodeURIComponent(n)); if (got) source = 'wix-original'; }
      if (!got) { failed++; results.push({ name: n, result: 'eroare' }); log(`blog-images: ${n}: nicio sursă`); continue; }

      const file = `${baseName(n)}.${TYPES[got.type]}`;
      const { error: upErr } = await db.storage.from(BUCKET).upload(file, got.bytes, { contentType: got.type, cacheControl: '31536000', upsert: false });
      if (upErr && !/exist|duplicate|409/i.test(String(upErr.message ?? upErr.statusCode ?? ''))) {
        failed++; results.push({ name: n, result: 'eroare', source }); log(`blog-images: ${n}: upload: ${errText(upErr)}`); continue;
      }
      copied++;
      map.set(n, publicBase + file);
      results.push({ name: n, result: 'copiat', source });
    }

    // 5. rescrierea adreselor în articole (doar pentru pozele care sunt deja în bucket)
    let changed = 0;
    for (const p of posts) {
      const cover = p.cover_url == null ? null : rewrite(String(p.cover_url), map);
      const html = rewrite(String(p.html ?? ''), map);
      if (cover === p.cover_url && html === String(p.html ?? '')) continue;
      changed++;
      if (dryRun) continue;
      const { error } = await db.from('blog_posts').update({ cover_url: cover, html }).eq('id', p.id);
      if (error) throw new Error(`blog_posts ${p.id}: ${error.message ?? error}`);
    }

    const remaining = names.size - map.size;
    return {
      dry_run: dryRun,
      images: { total: names.size, in_bucket: names.size - todo.length, copied, failed, remaining },
      posts: { total: posts.length, with_wix: withWix, changed },
      results,
      message: dryRun
        ? `Probă: ${todo.length} poze de copiat, ${withWix} articole cu poze pe Wix. Nu s-a schimbat nimic.`
        : remaining > 0 ? `Am copiat ${copied} poze; mai sunt ${remaining}. Apasă din nou.` : 'Toate pozele blogului sunt în Supabase.',
    };
  });
}
