// send-access — doar pentru adminii CRM: trimite familiilor pe email accesul în portal (un link cu care părintele
// își alege SINGUR parola). Parolele temporare create de parent-access nu se trimit și nu se citesc niciodată.
//
// Cerere:  POST cu Authorization: Bearer <tokenul adminului logat în CRM>
//   { "action": "status" }                                   → { email_configured, from, reply_to }
//   { "member_ids": ["…", …] }  sau  { "segment": "activ" | "expirat" | "fara_abonament" | "toti" }
//   + "dry_run": true | false   (implicit true; fără SMTP configurat rămâne mereu true: se arată doar ce s-ar trimite)
// Răspuns: 200 { ok, dry_run, email_configured, total, processed, sent, ready, failed, skipped, remaining_ids,
//            results: [{ member_id, parent, email, segment, status: 'ready' | 'sent' | 'failed' | 'skipped', reason?, reason_text? }],
//            preview? }   (preview = emailul primei familii, cu linkul înlocuit, doar la simulare)
//
// Pentru fiecare familie: email valid, emailul nu e la altă familie, nu e al unui admin, are cont de portal legat de ea
// (app_metadata.portal = 'parinte' și member_id = familia). Apoi: link de recuperare (auth.admin.generateLink, tip
// 'recovery') → emailul duce în portal cu token_hash (portalul îl verifică abia când părintele apasă butonul, ca
// scanerele de email care deschid linkurile să nu-l consume) → trimis prin SMTP (căsuța noreply@ de la Hostico,
// port 465) → rând în access_emails.
// Ritm (găzduire partajată): un email la ~2 secunde și cel mult MAX_PER_CALL familii pe apel; restul vine înapoi
// în remaining_ids, iar CRM-ul le trimite în apelul următor.
import { type Any, bearer, browserEndpoint, errText, HttpError, readJsonBody, serviceClient, userClient } from '../_shared/stripe-common.ts';
import { buildEmail, CONTACT_EMAIL, type Segment } from './email.ts';
import type { Mail, SendResult } from '../_shared/smtp.ts';

export type Mailer = { send(m: Mail): Promise<SendResult>; close(): Promise<void> };
export type SmtpSettings = { host: string; port: number; user: string; pass: string };
export type Deps = {
  env: (name: string) => string | undefined;
  createClient: (url: string, key: string, options?: Record<string, unknown>) => Any;
  makeMailer: (cfg: SmtpSettings) => Mailer;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
};

export const MAX_PER_CALL = 30;
export const MAX_IDS = 200;
export const SEND_INTERVAL_MS = 2000;
export const RETRY_WAIT_MS = 5000;
export const DEFAULT_FROM = 'Părinți și Copii de 10 <noreply@parintisicopiide10.com>';
export const DEFAULT_REPLY_TO = CONTACT_EMAIL;
export const DEFAULT_PORTAL = 'https://www.parintisicopiide10.com/portal';
export const SEGMENTS = ['activ', 'expirat', 'fara_abonament', 'toti'] as const;

const EMAIL_RE = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;
const FROM_RE = /^(?:([^<>@\r\n"]{1,80}) <([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)>|([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+))$/;

export const REASONS: Record<string, string> = {
  not_found: 'Familia nu mai există în CRM.',
  no_email: 'Familia nu are un email valid.',
  duplicate_email: 'Același email apare la mai multe familii.',
  admin_email: 'Emailul e al unui administrator.',
  no_account: 'Familia nu are încă un cont de portal.',
  not_portal: 'Pentru acest email există un cont care nu e de portal.',
  other_family: 'Contul de portal cu acest email e legat de altă familie.',
  lookup_failed: 'Nu am putut verifica contul. Încearcă din nou.',
  link_failed: 'Nu am putut crea linkul de acces.',
  send_failed: 'Serverul de email nu a acceptat mesajul.',
};

// data de azi în România (YYYY-MM-DD), ca public.ro_today()
export function roToday(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bucharest', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}
// activ = plan plătit și expires >= azi; expirat = a avut abonament (plan ≠ 'none'); fara_abonament = plan 'none'
export function segmentOf(m: { plan?: unknown; expires?: unknown }, today: string): Segment {
  const plan = String(m.plan ?? 'none') || 'none';
  if (plan === 'none') return 'fara_abonament';
  const exp = String(m.expires ?? '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(exp) && exp >= today ? 'activ' : 'expirat';
}
const norm = (e: unknown) => String(e ?? '').trim().toLowerCase();

// setările SMTP din secrete; null = emailul nu e configurat (simulare)
export function smtpSettings(env: Deps['env']): SmtpSettings | null {
  const host = (env('SMTP_HOST') ?? '').trim().toLowerCase();
  const user = (env('SMTP_USER') ?? '').trim();
  const pass = env('SMTP_PASS') ?? '';
  const port = Number((env('SMTP_PORT') ?? '').trim() || 465);
  if (!host || !user || !pass) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(500, 'config', 'Setările SMTP (SMTP_HOST / SMTP_PORT) nu sunt valide.');
  }
  return { host, port, user, pass };
}

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // browserEndpoint (CORS strict pe ALLOWED_ORIGINS, erori generice) e cel al funcțiilor Stripe; nu folosește Stripe
  const common = { ...deps, makeStripe: () => { throw new Error('fără Stripe'); } } as Any;

  return browserEndpoint(common, 'send-access', ['POST'], async (req) => {
    const body = await readJsonBody(req, 16_384);
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Trebuie să fii autentificat în CRM ca administrator.');
    const uc = userClient(common, token);
    const { data: u, error: uErr } = await uc.auth.getUser(token);
    if (uErr || !u?.user) throw new HttpError(401, 'unauthenticated', 'Sesiunea a expirat. Autentifică-te din nou în CRM.');
    const { data: isAdmin, error: aErr } = await uc.rpc('is_crm_admin');
    if (aErr || isAdmin !== true) throw new HttpError(403, 'forbidden', 'Doar administratorii CRM pot trimite accesul în portal.');
    const sentBy = norm(u.user.email);

    // configurarea: parola SMTP DOAR din secrete; expeditorul, adresa de răspuns și portalul se pot schimba din secrete
    const smtp = smtpSettings(deps.env);
    const configured = !!smtp;
    const from = (deps.env('MAIL_FROM') ?? '').trim() || DEFAULT_FROM;
    const replyTo = (deps.env('MAIL_REPLY_TO') ?? '').trim() || DEFAULT_REPLY_TO;
    const portalUrl = ((deps.env('PORTAL_URL') ?? '').trim() || DEFAULT_PORTAL).replace(/\/+$/, '');
    const fm = FROM_RE.exec(from);
    if (!fm || !EMAIL_RE.test(replyTo) || !/^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~/-]*)?$/.test(portalUrl)) {
      throw new HttpError(500, 'config', 'Adresa de expeditor (MAIL_FROM), cea de răspuns (MAIL_REPLY_TO) sau adresa portalului (PORTAL_URL) nu e validă.');
    }
    const fromName = (fm[1] ?? '').trim();
    const fromAddr = norm(fm[2] ?? fm[3]);

    if (body.action === 'status') return { email_configured: configured, from, reply_to: replyTo, max_per_call: MAX_PER_CALL };

    // ce familii: listă explicită sau un segment
    let ids: string[] | null = null;
    let segment: string | null = null;
    if (body.member_ids !== undefined) {
      if (!Array.isArray(body.member_ids) || body.member_ids.length > MAX_IDS ||
        body.member_ids.some((x) => typeof x !== 'string' || !x.trim() || x.length > 200)) {
        throw new HttpError(400, 'bad_request', `Lista de familii nu e validă (cel mult ${MAX_IDS} pe cerere).`);
      }
      ids = [...new Set((body.member_ids as string[]).map((x) => x.trim()))];
    } else if (typeof body.segment === 'string' && (SEGMENTS as readonly string[]).includes(body.segment)) {
      segment = body.segment;
    } else {
      throw new HttpError(400, 'bad_request', 'Alege familiile (member_ids) sau un grup (segment).');
    }
    if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') throw new HttpError(400, 'bad_request', 'dry_run trebuie să fie true sau false.');
    const dryRun = body.dry_run !== false || !configured;

    const db = serviceClient(common);
    const { data: members, error: mErr } = await db.from('members').select('id,parent,email,plan,expires');
    if (mErr || !Array.isArray(members)) throw new HttpError(500, 'server', 'Nu am putut citi familiile. Încearcă din nou.');
    const { data: admins, error: adErr } = await db.from('crm_admins').select('email');
    if (adErr || !Array.isArray(admins)) throw new HttpError(500, 'server', 'Nu am putut citi lista de administratori. Încearcă din nou.');
    const adminSet = new Set(admins.map((a: Any) => norm(a.email)));
    const emailCount = new Map<string, number>();
    for (const m of members) { const e = norm(m.email); if (e) emailCount.set(e, (emailCount.get(e) ?? 0) + 1); }
    const today = roToday(now());
    const byId = new Map(members.map((m: Any) => [String(m.id), m]));

    const targets: string[] = ids ?? members
      .filter((m: Any) => segment === 'toti' || segmentOf(m, today) === segment)
      .sort((a: Any, b: Any) => String(a.parent ?? '').localeCompare(String(b.parent ?? ''), 'ro') || String(a.id).localeCompare(String(b.id)))
      .map((m: Any) => String(m.id));
    const batch = targets.slice(0, MAX_PER_CALL);
    const remaining = targets.slice(MAX_PER_CALL);

    const results: Any[] = [];
    let preview: Any = null;
    let lastSend = 0;
    let mailer: Mailer | null = null;
    const skip = (r: Any, reason: string) => results.push({ ...r, status: 'skipped', reason, reason_text: REASONS[reason] });

    try {
      for (const id of batch) {
        const m: Any = byId.get(id);
        if (!m) { skip({ member_id: id, parent: '', email: '', segment: null }, 'not_found'); continue; }
        const email = norm(m.email);
        const seg = segmentOf(m, today);
        const r: Any = { member_id: id, parent: String(m.parent ?? ''), email, segment: seg };
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) { skip(r, 'no_email'); continue; }
        if ((emailCount.get(email) ?? 0) > 1) { skip(r, 'duplicate_email'); continue; }
        if (adminSet.has(email)) { skip(r, 'admin_email'); continue; }
        const { data: lk, error: lkErr } = await db.rpc('admin_portal_lookup', { p_email: email });
        if (lkErr || !lk || typeof lk !== 'object') { skip(r, 'lookup_failed'); continue; }
        if (!lk.user_id) { skip(r, 'no_account'); continue; }
        if (lk.portal !== 'parinte') { skip(r, 'not_portal'); continue; }
        if (lk.member_id !== id) { skip(r, 'other_family'); continue; }

        if (dryRun) {
          results.push({ ...r, status: 'ready' });
          if (!preview) preview = { member_id: id, ...buildEmail({ parent: r.parent, email, segment: seg, expires: m.expires, link: `${portalUrl}?token_hash=…&type=recovery`, portalUrl, contact: replyTo }) };
          continue;
        }

        // linkul personal (o singură folosință); token_hash nu se loghează și nu se întoarce în răspuns
        let link = '';
        try {
          const { data: gl, error: glErr } = await db.auth.admin.generateLink({ type: 'recovery', email, options: { redirectTo: portalUrl } });
          const hashed = gl?.properties?.hashed_token;
          if (glErr || typeof hashed !== 'string' || !/^[A-Za-z0-9_-]{8,200}$/.test(hashed)) throw new Error(glErr?.message ?? 'fără hashed_token');
          link = `${portalUrl}?token_hash=${encodeURIComponent(hashed)}&type=recovery`;
        } catch (e) {
          log(`send-access: linkul nu a putut fi creat pentru membrul ${id}: ${errText(e)}`);
          results.push({ ...r, status: 'failed', reason: 'link_failed', reason_text: REASONS.link_failed });
          await record(db, log, { member_id: id, email, segment: seg, status: 'failed', error: 'link_failed', sent_by: sentBy });
          continue;
        }
        const mail = buildEmail({ parent: r.parent, email, segment: seg, expires: m.expires, link, portalUrl, contact: replyTo });
        const msg: Mail = { from: fromAddr, fromName, to: email, replyTo, subject: mail.subject, text: mail.text, html: mail.html };

        // ritm: cel puțin SEND_INTERVAL_MS între două trimiteri (găzduirea limitează emailurile pe oră)
        const wait = lastSend ? lastSend + SEND_INTERVAL_MS - now() : 0;
        if (wait > 0) await sleep(wait);
        mailer = mailer ?? deps.makeMailer(smtp!);
        let res = await mailer.send(msg);
        if (!res.ok && res.temporary) {           // 4xx / conexiune căzută: o singură reîncercare, pe o conexiune nouă
          await sleep(RETRY_WAIT_MS);
          res = await mailer.send(msg);
        }
        lastSend = now();
        if (res.ok) {
          results.push({ ...r, status: 'sent' });
          await record(db, log, { member_id: id, email, segment: seg, status: 'sent', error: '', provider_id: res.id ?? null, sent_by: sentBy });
        } else {
          const err = `smtp ${res.code ?? 0}: ${res.error ?? ''}`.slice(0, 300);
          log(`send-access: emailul pentru membrul ${id} nu a plecat: ${err}`);
          results.push({ ...r, status: 'failed', reason: 'send_failed', reason_text: REASONS.send_failed });
          await record(db, log, { member_id: id, email, segment: seg, status: 'failed', error: err, sent_by: sentBy });
        }
      }
    } finally {
      if (mailer) await mailer.close().catch(() => {});
    }

    const count = (s: string) => results.filter((x) => x.status === s).length;
    if (!dryRun) log(`send-access: ${count('sent')} trimise, ${count('failed')} eșuate, ${count('skipped')} sărite`);
    return {
      dry_run: dryRun, email_configured: configured, segment, total: targets.length, processed: batch.length,
      sent: count('sent'), ready: count('ready'), failed: count('failed'), skipped: count('skipped'),
      remaining_ids: remaining, results, ...(preview ? { preview } : {}),
    };
  });
}

// jurnalul trimiterilor (access_emails); un eșec aici nu oprește trimiterea
async function record(db: Any, log: (m: string) => void, row: Record<string, unknown>): Promise<void> {
  try {
    const { error } = await db.from('access_emails').insert(row);
    if (error) log(`send-access: nu am putut salva în access_emails: ${error.message ?? error}`);
  } catch (e) {
    log(`send-access: nu am putut salva în access_emails: ${errText(e)}`);
  }
}
