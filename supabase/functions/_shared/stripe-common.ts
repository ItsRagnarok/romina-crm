// Ajutoare comune pentru funcțiile Stripe (stripe-checkout, stripe-webhook, stripe-portal, stripe-checkout-status,
// stripe-sync-products). Fără nimic specific Deno și fără importuri npm:, ca logica să poată fi testată și cu Node.
//
// Reguli comune:
//   * Cheile vin DOAR din mediul funcției (Supabase → Edge Functions → Secrets): STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET.
//     SUPABASE_URL, SUPABASE_ANON_KEY și SUPABASE_SERVICE_ROLE_KEY le pune Supabase automat.
//   * CORS strict: ALLOWED_ORIGINS = adresele site-ului / portalului / CRM-ului, separate prin virgulă
//     (ex. „https://parintisicopiide10.com,https://romina-crm.vercel.app”). Gol = funcțiile apelate din browser refuză tot.
//   * Erorile întoarse sunt generice (în română); detaliile tehnice merg doar în logurile funcției.

// Versiunea bibliotecii și a API-ului Stripe sunt fixate: o actualizare se face deliberat, cu testele rulate din nou.
export const STRIPE_NPM = 'stripe@23.2.0';
export const STRIPE_API_VERSION = '2026-11-18.endive';

export type Env = (name: string) => string | undefined;
// deno-lint-ignore no-explicit-any
export type Any = any;
// deno-lint-ignore no-explicit-any
export type CreateClient = (url: string, key: string, options?: Record<string, unknown>) => any;
// deno-lint-ignore no-explicit-any
export type MakeStripe = (secretKey: string) => any;

export type Deps = {
  env: Env;
  createClient: CreateClient;
  makeStripe: MakeStripe;
  cryptoProvider?: unknown;            // Stripe.createSubtleCryptoProvider() (Deno); doar pentru webhook
  log?: (msg: string) => void;
  now?: () => number;                  // milisecunde; testele îl fixează
};

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const MSG = {
  server: 'A apărut o eroare. Te rugăm să încerci din nou peste câteva minute.',
  config: 'Plata online nu este configurată încă.',
  origin: 'Cererea vine de pe o adresă care nu e permisă.',
  method: 'Metodă nepermisă.',
  big: 'Cererea e prea mare.',
  json: 'Cererea nu e validă.',
  login: 'Trebuie să fii autentificat în portal.',
};

export function allowedOrigins(env: Env): string[] {
  return (env('ALLOWED_ORIGINS') ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(s));
}

export function corsHeaders(origin: string | null, allowed: string[], methods: string): Record<string, string> {
  const h: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': `${methods}, OPTIONS`,
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (origin && allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

export function jsonResponse(status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...extra, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

// Cadrul comun pentru funcțiile apelate din browser: OPTIONS, origine din listă (obligatorie), metodă, erori generice.
// handle primește originea verificată (folosită pentru adresele de întoarcere).
export function browserEndpoint(
  deps: Deps,
  name: string,
  methods: string[],
  handle: (req: Request, origin: string) => Promise<Record<string, unknown>>,
): (req: Request) => Promise<Response> {
  const log = deps.log ?? ((m: string) => console.log(m));
  return async (req: Request): Promise<Response> => {
    const allowed = allowedOrigins(deps.env);
    const origin = (req.headers.get('origin') ?? '').replace(/\/+$/, '') || null;
    const cors = corsHeaders(origin, allowed, methods.join(', '));
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: origin && allowed.includes(origin) ? 204 : 403, headers: cors });
    }
    try {
      if (!origin || !allowed.includes(origin)) throw new HttpError(403, 'origin', MSG.origin);
      if (!methods.includes(req.method)) throw new HttpError(405, 'method', MSG.method);
      const body = await handle(req, origin);
      return jsonResponse(200, { ok: true, ...body }, cors);
    } catch (e) {
      if (e instanceof HttpError) {
        if (e.status >= 500) log(`${name}: ${e.code}`);
        return jsonResponse(e.status, { ok: false, code: e.code, error: e.message }, cors);
      }
      log(`${name}: eroare neașteptată: ${errText(e)}`);
      return jsonResponse(500, { ok: false, code: 'server', error: MSG.server }, cors);
    }
  };
}

export function errText(e: unknown): string {
  const any = e as Any;
  const parts = [any?.type, any?.code, any?.message ?? String(e)].filter(Boolean);
  return parts.join(' · ').slice(0, 500);
}

export async function readJsonBody(req: Request, maxBytes = 4096): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get('content-length') ?? '0');
  if (len > maxBytes) throw new HttpError(413, 'too_large', MSG.big);
  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > maxBytes) throw new HttpError(413, 'too_large', MSG.big);
  try {
    const parsed = JSON.parse(raw || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* mai jos */ }
  throw new HttpError(400, 'bad_request', MSG.json);
}

export function bearer(req: Request): string {
  return /^Bearer\s+(\S{1,4096})$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? '';
}

export function requireEnv(env: Env, ...names: string[]): string[] {
  const vals = names.map((n) => env(n) ?? '');
  if (vals.some((v) => !v)) throw new HttpError(500, 'config', MSG.config);
  return vals;
}

const CLIENT_OPTS = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

export function serviceClient(deps: Deps): Any {
  const url = deps.env('SUPABASE_URL') ?? '';
  const key = deps.env('SUPABASE_SERVICE_ROLE_KEY') || deps.env('SUPABASE_SECRET_KEY') || '';
  if (!url || !key) throw new HttpError(500, 'config', MSG.config);
  return deps.createClient(url, key, CLIENT_OPTS);
}

export function userClient(deps: Deps, token: string): Any {
  const url = deps.env('SUPABASE_URL') ?? '';
  const key = deps.env('SUPABASE_ANON_KEY') || deps.env('SUPABASE_PUBLISHABLE_KEY') || '';
  if (!url || !key) throw new HttpError(500, 'config', MSG.config);
  return deps.createClient(url, key, { ...CLIENT_OPTS, global: { headers: { Authorization: `Bearer ${token}` } } });
}

export function stripeClient(deps: Deps): Any {
  const [key] = requireEnv(deps.env, 'STRIPE_SECRET_KEY');
  if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/.test(key)) throw new HttpError(500, 'config', MSG.config);
  return deps.makeStripe(key);
}

// apel rpc la o funcție stripe_* (doar service_role); o eroare a bazei devine 500 generic
export async function rpc(db: Any, fn: string, p: Record<string, unknown>): Promise<Any> {
  const { data, error } = await db.rpc(fn, { p });
  if (error) throw new Error(`rpc ${fn}: ${error.message ?? error}`);
  return data;
}

// Părintele logat în portal (contul creat de CRM prin parent-access): token valid, app_metadata.portal = 'parinte',
// email confirmat și același email ca familia. Întoarce null dacă tokenul lipsește / nu e de portal.
export async function portalParent(deps: Deps, token: string, db: Any): Promise<{ member_id: string; email: string; stripe_customer_id: string | null; live_plans: string[]; parent: string } | null> {
  if (!token) return null;
  const anonKey = deps.env('SUPABASE_ANON_KEY') || deps.env('SUPABASE_PUBLISHABLE_KEY') || '';
  if (token === anonKey) return null;                 // site-ul trimite cheia publică, nu un utilizator
  let user: Any = null;
  try {
    const { data, error } = await userClient(deps, token).auth.getUser(token);
    if (!error) user = data?.user ?? null;
  } catch { user = null; }
  const meta = user?.app_metadata ?? {};
  if (!user || meta.portal !== 'parinte' || typeof meta.member_id !== 'string' || !meta.member_id) return null;
  if (!user.email_confirmed_at || !user.email) return null;
  const ctx = await rpc(db, 'stripe_member_context', { member_id: meta.member_id, email: String(user.email) });
  if (!ctx || !ctx.member_id) return null;
  return { member_id: ctx.member_id, email: ctx.email, stripe_customer_id: ctx.stripe_customer_id ?? null, live_plans: ctx.live_plans ?? [], parent: ctx.parent ?? '' };
}

// lei (2 zecimale) din bani (subunitate Stripe)
export const lei = (minor: unknown): number => Math.round(Number(minor ?? 0)) / 100;
export const idOf = (x: unknown): string | null => (typeof x === 'string' ? x : (x as Any)?.id ?? null);

export const OFFER_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export const SESSION_ID_RE = /^cs_(test|live)_[A-Za-z0-9]{10,250}$/;
