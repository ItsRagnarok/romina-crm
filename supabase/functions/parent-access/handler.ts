// parent-access — logica funcției (fără nimic specific Deno, ca să poată fi testată și cu Node).
//
// Adminul CRM-ului (index.html, fișa familiei → „Acces portal”) creează contul de portal al unei familii
// sau îi resetează parola. Nu există încă SMTP, deci nu se trimite niciun email: parola temporară este
// întoarsă O SINGURĂ DATĂ adminului, care i-o transmite părintelui.
//
// Cerere:  POST  { "member_id": "<members.id>", "action": "create" | "reset" }
//          Authorization: Bearer <tokenul adminului logat>   (supabase-js îl pune singur la functions.invoke)
// Răspuns: 200   { ok: true, action, member_id, email, password, message }
//          4xx/5xx { ok: false, code, error }   (error = mesaj în română, de arătat adminului)
//
// Siguranță: adminul e verificat cu tokenul LUI (rpc is_crm_admin, ca în CRM); emailul vine din members
// (nu din cerere); nu se creează/resetează niciodată contul unui email din crm_admins; parola nu se loghează.
// Legătura cont → familie: app_metadata { portal: 'parinte', member_id } (pusă la create ȘI la reset; utilizatorul
// nu o poate schimba). Baza de date (my_member_id) cere în plus ca emailul contului să fie cel al familiei.
// Un email folosit la mai multe familii e refuzat (409 duplicate_email); un cont existent care NU a fost creat
// din CRM (fără app_metadata.portal = 'parinte') nu e atins (409 not_portal). La reset, sesiunile vechi se închid.

export type Env = (name: string) => string | undefined;
// deno-lint-ignore no-explicit-any
export type CreateClient = (url: string, key: string, options?: Record<string, unknown>) => any;
export type Deps = {
  env: Env;
  createClient: CreateClient;
  randomBytes?: (n: number) => Uint8Array;
  log?: (msg: string) => void;
};

// fără caractere ușor de confundat: 0 O o, 1 l I i
export const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';

const cryptoBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));

// 12 caractere aleatoare (criptografic, fără bias), în 3 grupe de câte 4: „Kp7m-Qx3t-Hn9w” (14 caractere cu cratimele).
// Conține mereu cel puțin o literă mică, o literă mare și o cifră (ca să treacă și regulile stricte de parolă).
export function generatePassword(randomBytes: (n: number) => Uint8Array = cryptoBytes): string {
  const n = PASSWORD_ALPHABET.length;              // 55
  const limit = 256 - (256 % n);                   // 220: peste el, octetul se aruncă (fără bias)
  for (let attempt = 0; attempt < 1000; attempt++) {
    const out: string[] = [];
    while (out.length < 12) {
      for (const b of randomBytes(32)) {
        if (b < limit && out.length < 12) out.push(PASSWORD_ALPHABET[b % n]);
      }
    }
    const s = out.join('');
    if (/[a-z]/.test(s) && /[A-Z]/.test(s) && /[2-9]/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
  }
  throw new Error('generatorul de parole nu a produs o parolă validă');
}

const EMAIL_RE = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function corsHeaders(origin: string | null, allowed: string[]): Record<string, string> {
  const h: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (!allowed.length) h['Access-Control-Allow-Origin'] = '*';
  else if (origin && allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const rand = deps.randomBytes ?? cryptoBytes;

  return async (req: Request): Promise<Response> => {
    // PORTAL_ALLOWED_ORIGINS (opțional): ex. „https://romina-crm.vercel.app,http://localhost:8080”; gol = orice origine
    const allowed = (deps.env('PORTAL_ALLOWED_ORIGINS') ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    const origin = req.headers.get('origin');
    const cors = corsHeaders(origin, allowed);
    const json = (status: number, body: Record<string, unknown>) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    const fail = (e: HttpError) => json(e.status, { ok: false, code: e.code, error: e.message });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (allowed.length && origin && !allowed.includes(origin)) {
        throw new HttpError(403, 'origin', 'Cererea vine de pe o adresă care nu e permisă pentru această funcție.');
      }
      if (req.method !== 'POST') throw new HttpError(405, 'method', 'Funcția acceptă doar cereri POST.');

      const authHeader = req.headers.get('authorization') ?? '';
      const token = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1] ?? '';
      if (!token) throw new HttpError(401, 'unauthenticated', 'Trebuie să fii autentificat în CRM ca administrator.');

      const raw = await req.text();
      if (raw.length > 10_000) throw new HttpError(413, 'bad_request', 'Cererea e prea mare.');
      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw || '{}');
        body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        throw new HttpError(400, 'bad_request', 'Cererea nu e un JSON valid.');
      }
      const memberId = typeof body.member_id === 'string' ? body.member_id.trim() : '';
      const action = body.action;
      if (!memberId || memberId.length > 200) throw new HttpError(400, 'bad_request', 'Lipsește familia (member_id).');
      if (action !== 'create' && action !== 'reset') {
        throw new HttpError(400, 'bad_request', 'Acțiunea trebuie să fie „create” (creează cont) sau „reset” (resetează parola).');
      }

      const url = deps.env('SUPABASE_URL');
      const anonKey = deps.env('SUPABASE_ANON_KEY') || deps.env('SUPABASE_PUBLISHABLE_KEY');
      const serviceKey = deps.env('SUPABASE_SERVICE_ROLE_KEY') || deps.env('SUPABASE_SECRET_KEY');
      if (!url || !anonKey || !serviceKey) {
        throw new HttpError(500, 'config', 'Funcția nu e configurată (lipsesc cheile Supabase din mediul funcției).');
      }
      const clientOpts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

      // 1. cine cheamă: un admin CRM, verificat cu tokenul lui (aceleași reguli ca în baza de date)
      const userClient = deps.createClient(url, anonKey, { ...clientOpts, global: { headers: { Authorization: `Bearer ${token}` } } });
      const { data: userData, error: userErr } = await userClient.auth.getUser(token);
      if (userErr || !userData?.user) throw new HttpError(401, 'unauthenticated', 'Sesiunea a expirat. Autentifică-te din nou în CRM.');
      const { data: isAdmin, error: adminErr } = await userClient.rpc('is_crm_admin');
      if (adminErr || isAdmin !== true) {
        throw new HttpError(403, 'forbidden', 'Doar administratorii CRM pot crea conturi de portal sau reseta parole.');
      }

      // 2. familia și emailul ei (citite tot cu drepturile adminului, prin RLS)
      const { data: member, error: memberErr } = await userClient.from('members').select('id,email').eq('id', memberId).maybeSingle();
      if (memberErr) throw new HttpError(500, 'server', 'Nu am putut citi familia din baza de date. Încearcă din nou.');
      if (!member) throw new HttpError(404, 'not_found', 'Familia nu mai există în CRM.');
      const email = String(member.email ?? '').trim().toLowerCase();
      if (!email || !EMAIL_RE.test(email) || email.length > 254) {
        throw new HttpError(400, 'no_email', 'Familia nu are un email valid în CRM. Completează emailul în fișă, salvează și încearcă din nou.');
      }

      const admin = deps.createClient(url, serviceKey, clientOpts);

      // 3. nu atingem niciodată contul unui administrator
      const { data: adminRow, error: adminRowErr } = await admin.from('crm_admins').select('email').eq('email', email).maybeSingle();
      if (adminRowErr) throw new HttpError(500, 'server', 'Nu am putut verifica emailul. Încearcă din nou.');
      if (adminRow) {
        throw new HttpError(409, 'admin_email', 'Emailul acesta este al unui administrator CRM; nu poate fi folosit pentru portalul părinților.');
      }

      // 4. câte familii au emailul acesta și contul Auth existent, prin admin_portal_lookup (doar service_role)
      const { data: lookup, error: findErr } = await admin.rpc('admin_portal_lookup', { p_email: email });
      if (findErr || !lookup || typeof lookup !== 'object') {
        throw new HttpError(500, 'server', 'Nu am putut verifica dacă familia are deja cont. Încearcă din nou.');
      }
      if (Number(lookup.members) > 1) {
        throw new HttpError(409, 'duplicate_email',
          'Emailul acesta apare la mai multe familii în CRM. Corectează întâi emailul în fișe, ca fiecare familie să aibă adresa ei.');
      }
      const existingId: string | null = typeof lookup.user_id === 'string' && lookup.user_id ? lookup.user_id : null;
      if (existingId && lookup.portal !== 'parinte') {
        throw new HttpError(409, 'not_portal',
          'Pentru acest email există deja un cont care nu a fost creat din CRM pentru portal. Verifică-l în Supabase (Authentication → Users) înainte să dai acces.');
      }
      const appMetadata = { portal: 'parinte', member_id: memberId };

      const password = generatePassword(rand);
      if (action === 'create') {
        if (existingId) throw new HttpError(409, 'exists', 'Există deja un cont de portal pentru acest email. Folosește „Resetează parola”.');
        const { error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: appMetadata });
        if (error) {
          if (error.code === 'email_exists' || /already (been )?registered|already exists/i.test(error.message ?? '')) {
            throw new HttpError(409, 'exists', 'Există deja un cont de portal pentru acest email. Folosește „Resetează parola”.');
          }
          log(`parent-access: crearea contului a eșuat pentru membrul ${memberId}: ${error.message ?? error}`);
          throw new HttpError(500, 'server', 'Supabase nu a putut crea contul. Încearcă din nou peste câteva minute.');
        }
        log(`parent-access: cont creat pentru membrul ${memberId}`);
        return json(200, { ok: true, action, member_id: memberId, email, password, message: 'Contul de portal a fost creat.' });
      }

      if (!existingId) throw new HttpError(404, 'no_account', 'Familia nu are încă un cont de portal. Folosește „Creează cont”.');
      const { error } = await admin.auth.admin.updateUserById(existingId, { password, email_confirm: true, app_metadata: appMetadata });
      if (error) {
        log(`parent-access: resetarea parolei a eșuat pentru membrul ${memberId}: ${error.message ?? error}`);
        throw new HttpError(500, 'server', 'Supabase nu a putut schimba parola. Încearcă din nou peste câteva minute.');
      }
      if (lookup.member_id !== memberId) {
        log(`parent-access: contul a fost legat de membrul ${memberId} (înainte: ${lookup.member_id ?? 'niciunul'})`);
      }
      // sesiunile deschise cu parola veche (refresh token-urile) se închid; eșecul nu anulează resetarea
      const { error: revokeErr } = await admin.rpc('admin_revoke_sessions', { p_user: existingId });
      if (revokeErr) log(`parent-access: sesiunile vechi nu au putut fi închise pentru membrul ${memberId}: ${revokeErr.message ?? revokeErr}`);
      log(`parent-access: parolă resetată pentru membrul ${memberId}`);
      return json(200, {
        ok: true, action, member_id: memberId, email, password, sessions_revoked: !revokeErr,
        message: revokeErr
          ? 'Parola a fost resetată, dar sesiunile deschise înainte nu au putut fi închise automat.'
          : 'Parola a fost resetată, iar sesiunile deschise înainte au fost închise.',
      });
    } catch (e) {
      if (e instanceof HttpError) return fail(e);
      log(`parent-access: eroare neașteptată: ${e instanceof Error ? e.message : String(e)}`);
      return fail(new HttpError(500, 'server', 'A apărut o eroare neașteptată. Încearcă din nou.'));
    }
  };
}
