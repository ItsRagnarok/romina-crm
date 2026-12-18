// mail-inbox — doar pentru adminii CRM: căsuța contact@parintisicopiide10.com în CRM (Mesaje → „Căsuța contact@”).
// Citește prin IMAP (glc58.hostico.ro:993, TLS) și trimite prin SMTP (465, TLS), autentificat ca CONTACT_USER / CONTACT_PASS.
// Răspunsurile trimise se pun și în dosarul „Trimise” al căsuței (APPEND), ca să apară și în webmail.
//
// Cerere:  POST cu Authorization: Bearer <tokenul adminului logat în CRM>
//   { action: 'status' }                                     → { configured, address, unread?, total?, missing? }
//   { action: 'list', folder?: 'INBOX'|'Sent', page?: 1, unread_only?: false }
//                                                            → { configured, folder, page, pages, total, unread, uidvalidity, messages: [...] }
//   { action: 'get', folder?, uid, uidvalidity? }            → { message }  (îl marchează citit)
//   { action: 'reply', folder?, uid, uidvalidity?, body }    → { sent, to, subject, message_id, saved_to_sent }
//   { action: 'compose', to, subject, body }                 → { sent, to, subject, message_id, saved_to_sent }  (fără parolă: dry_run)
//   { action: 'mark_unread' | 'mark_read', folder?, uid }    → { uid, seen }
//   { action: 'delete', folder?, uid }                       → { deleted, trash }  (mutat în Coș / Trash)
// Fără CONTACT_PASS (sau celelalte setări): nimic nu se conectează; răspunsul spune configured:false (și ce lipsește).
//
// Funcția nu citește și nu scrie nimic în baza de date (doar verifică adminul cu is_crm_admin). Legătura expeditor → familie
// o face CRM-ul, cu familiile pe care le are deja. Conținutul emailurilor nu se loghează niciodată (doar acțiunea și codul).
import { type Any, bearer, browserEndpoint, HttpError, readJsonBody, userClient } from '../_shared/stripe-common.ts';
import { type Connect, findSpecial, ImapClient, ImapError } from '../_shared/imap.ts';
import { type Addr, buildPlainMessage, bytesToBin, cleanLine, decodeWords, parseMail, previewText, quoteText, replyReferences, replySubject } from '../_shared/mime.ts';
import { SmtpClient } from '../_shared/smtp.ts';

export type Deps = {
  env: (name: string) => string | undefined;
  createClient: (url: string, key: string, options?: Record<string, unknown>) => Any;
  connectImap: Connect;
  connectSmtp: Connect;
  now?: () => number;
  rand?: () => string;
  log?: (msg: string) => void;
};

export const DEFAULT_ADDRESS = 'contact@parintisicopiide10.com';
export const DEFAULT_NAME = 'Părinți și Copii de 10';
export const PAGE_SIZE = 25;
export const MAX_MESSAGE_BYTES = 1_500_000;   // cât se descarcă dintr-un email (restul: „mesaj tăiat”)
export const PREVIEW_BYTES = 8192;
export const MAX_BODY = 20_000;               // textul scris de admin
export const MAX_RECIPIENTS = 10;
const FOLDERS = ['INBOX', 'Sent'] as const;
type Folder = typeof FOLDERS[number];

export const EMAIL_RE = /^[^\s@<>()",;:\\[\]]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export const MSG = {
  auth: 'Nu am putut intra în căsuța contact@: serverul de email a refuzat parola (secretul CONTACT_PASS).',
  net: 'Serverul de email nu răspunde acum. Încearcă din nou peste câteva minute.',
  imap: 'Serverul de email a refuzat operația. Încearcă din nou.',
  send: 'Serverul de email nu a acceptat mesajul, deci nu a plecat nimic. Încearcă din nou peste câteva minute.',
  stale: 'Căsuța s-a schimbat între timp. Reîmprospătează lista.',
  notFound: 'Mesajul nu mai există în căsuță (poate a fost mutat sau șters din webmail).',
};

export type MailSettings = { imapHost: string; imapPort: number; smtpHost: string; smtpPort: number; user: string; pass: string; name: string };
// setările din secrete; null = căsuța nu e configurată (missing = numele secretelor care lipsesc)
export function mailSettings(env: Deps['env']): { cfg: MailSettings | null; address: string; missing: string[] } {
  const get = (k: string) => (env(k) ?? '').trim();
  const user = get('CONTACT_USER').toLowerCase();
  const address = EMAIL_RE.test(user) ? user : DEFAULT_ADDRESS;
  const missing = ['IMAP_HOST', 'SMTP_HOST', 'CONTACT_USER', 'CONTACT_PASS'].filter((k) => !(k === 'CONTACT_PASS' ? env(k) : get(k)));
  if (missing.length) return { cfg: null, address, missing };
  const imapHost = get('IMAP_HOST').toLowerCase(), smtpHost = get('SMTP_HOST').toLowerCase();
  const imapPort = Number(get('IMAP_PORT') || 993), smtpPort = Number(get('SMTP_PORT') || 465);
  const port = (p: number) => Number.isInteger(p) && p > 0 && p < 65536;
  if (!HOST_RE.test(imapHost) || !HOST_RE.test(smtpHost) || !port(imapPort) || !port(smtpPort) || !EMAIL_RE.test(user)) {
    throw new HttpError(500, 'config', 'Setările căsuței contact@ (IMAP_HOST / IMAP_PORT / SMTP_HOST / SMTP_PORT / CONTACT_USER) nu sunt valide.');
  }
  const name = cleanLine(env('CONTACT_FROM_NAME') ?? '').replace(/["\\<>]/g, '').slice(0, 80) || DEFAULT_NAME;
  return { cfg: { imapHost, imapPort, smtpHost, smtpPort, user, pass: env('CONTACT_PASS') ?? '', name }, address, missing: [] };
}

const MONTHS = ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie', 'august', 'septembrie', 'octombrie', 'noiembrie', 'decembrie'];
// „18 decembrie 2026, la 12:05” (ora României)
export function roDateTime(iso: string | null): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Bucharest', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return `${Number(p.day)} ${MONTHS[Number(p.month) - 1]} ${p.year}, la ${p.hour}:${p.minute}`;
}

// textul răspunsului: ce a scris adminul + mesajul original citat
export function replyText(body: string, orig: { date: string | null; from: Addr | null; text: string }): string {
  const when = roDateTime(orig.date);
  const who = orig.from ? `${orig.from.name ? orig.from.name + ' ' : ''}<${orig.from.email}>` : 'expeditorul';
  const head = `${when ? `În ${when}, ` : ''}${who} a scris:`;
  return `${body.replace(/\r\n?/g, '\n').trimEnd()}\n\n${head}\n${quoteText(orig.text || '')}`;
}

const asUid = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 4294967295 ? v : 0);
function folderOf(v: unknown): Folder {
  if (v === undefined || v === null || v === '') return 'INBOX';
  if (typeof v === 'string' && (FOLDERS as readonly string[]).includes(v)) return v as Folder;
  throw new HttpError(400, 'bad_request', 'Dosarul cerut nu e valid (INBOX sau Sent).');
}
function needUid(body: Record<string, unknown>): number {
  const uid = asUid(body.uid);
  if (!uid) throw new HttpError(400, 'bad_request', 'Lipsește mesajul (uid).');
  return uid;
}
function textField(v: unknown, label: string, max: number, required = true): string {
  if (v === undefined && !required) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'bad_request', `${label} lipsește.`);
  const t = v.replace(/\r\n?/g, '\n');
  if (required && !t.trim()) throw new HttpError(400, 'bad_request', `${label} e gol.`);
  if (t.length > max) throw new HttpError(400, 'too_long', `${label} e prea lung (cel mult ${max} de caractere).`);
  return t;
}
export function parseRecipients(v: unknown): string[] {
  if (typeof v !== 'string' && !Array.isArray(v)) throw new HttpError(400, 'bad_to', 'Scrie adresa de email a destinatarului.');
  const list = (Array.isArray(v) ? v.map(String) : v.split(/[,;\s]+/)).map((x) => x.trim().replace(/^<|>$/g, '').toLowerCase()).filter(Boolean);
  const uniq = [...new Set(list)];
  if (!uniq.length) throw new HttpError(400, 'bad_to', 'Scrie adresa de email a destinatarului.');
  if (uniq.length > MAX_RECIPIENTS) throw new HttpError(400, 'bad_to', `Cel mult ${MAX_RECIPIENTS} destinatari pe un mesaj.`);
  const bad = uniq.filter((e) => e.length > 254 || !EMAIL_RE.test(e));
  if (bad.length) throw new HttpError(400, 'bad_to', `Adresa nu e validă: ${bad[0].slice(0, 80)}`);
  return uniq;
}
const addrOut = (a: { name: string; email: string } | null | undefined) => (a ? { name: decodeWords(a.name).replace(/\s+/g, ' ').trim().slice(0, 200), email: a.email } : null);

export function makeHandler(deps: Deps): (req: Request) => Promise<Response> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const now = deps.now ?? (() => Date.now());
  const rand = deps.rand ?? (() => crypto.randomUUID().replace(/-/g, ''));
  const common = { ...deps, makeStripe: () => { throw new Error('fără Stripe'); } } as Any;

  return browserEndpoint(common, 'mail-inbox', ['POST'], async (req) => {
    const body = await readJsonBody(req, 65_536);
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Trebuie să fii autentificat în CRM ca administrator.');
    const uc = userClient(common, token);
    const { data: u, error: uErr } = await uc.auth.getUser(token);
    if (uErr || !u?.user) throw new HttpError(401, 'unauthenticated', 'Sesiunea a expirat. Autentifică-te din nou în CRM.');
    const { data: isAdmin, error: aErr } = await uc.rpc('is_crm_admin');
    if (aErr || isAdmin !== true) throw new HttpError(403, 'forbidden', 'Doar administratorii CRM pot citi căsuța contact@.');

    const action = typeof body.action === 'string' ? body.action : '';
    if (!['status', 'list', 'get', 'reply', 'compose', 'mark_unread', 'mark_read', 'delete'].includes(action)) {
      throw new HttpError(400, 'bad_request', 'Acțiune necunoscută.');
    }
    const { cfg, address, missing } = mailSettings(deps.env);
    const off = { configured: false, address, missing };

    // ---------- fără parolă: nimic nu se conectează ----------
    if (!cfg) {
      if (action === 'status') return off;
      if (action === 'list') return { ...off, folder: folderOf(body.folder), page: 1, pages: 0, total: 0, unread: 0, messages: [] };
      if (action === 'compose') {
        const to = parseRecipients(body.to);
        const subject = cleanLine(textField(body.subject, 'Subiectul', 200));
        textField(body.body, 'Mesajul', MAX_BODY);
        return { ...off, dry_run: true, sent: false, to, subject };
      }
      if (action === 'reply') { needUid(body); textField(body.body, 'Răspunsul', MAX_BODY); return { ...off, dry_run: true, sent: false }; }
      return { ...off, dry_run: true };
    }

    const domain = cfg.user.split('@')[1];
    const imap = new ImapClient({ host: cfg.imapHost, port: cfg.imapPort, user: cfg.user, pass: cfg.pass, maxLiteral: MAX_MESSAGE_BYTES + 65_536 }, deps.connectImap);
    const me: Addr = { name: cfg.name, email: cfg.user };
    let sentBox: string | null = null, trashBox: string | null = null;
    const boxes = async () => {
      if (sentBox === null) {
        const l = await imap.list();
        sentBox = findSpecial(l, '\\Sent');
        trashBox = findSpecial(l, '\\Trash');
      }
      return { sent: sentBox, trash: trashBox ?? '' };
    };
    const boxFor = async (f: Folder) => (f === 'INBOX' ? 'INBOX' : (await boxes()).sent);
    const checkValidity = (have: number) => {
      const want = body.uidvalidity;
      if (typeof want === 'number' && have && want !== have) throw new HttpError(409, 'stale', MSG.stale);
    };
    // trimitere SMTP (contact@ → destinatari) + copie în Trimise; întoarce dacă s-a salvat copia
    const sendAndSave = async (raw: string, to: string[], msgId: string): Promise<{ saved: boolean; box: string }> => {
      const smtp = new SmtpClient({ host: cfg.smtpHost, port: cfg.smtpPort, user: cfg.user, pass: cfg.pass, heloName: domain }, deps.connectSmtp);
      const res = await smtp.sendRaw(cfg.user, to, raw, msgId);
      await smtp.close().catch(() => {});
      if (!res.ok) {
        log(`mail-inbox: ${action}: smtp ${res.code ?? 0}: ${String(res.error ?? '').slice(0, 200)}`);
        throw new HttpError(502, 'send_failed', MSG.send);
      }
      try {
        const { sent } = await boxes();
        if (!sent) return { saved: false, box: '' };
        await imap.append(sent, new TextEncoder().encode(raw), ['\\Seen']);
        return { saved: true, box: sent };
      } catch (e) {
        log(`mail-inbox: ${action}: copia în Trimise nu s-a salvat: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
        return { saved: false, box: '' };
      }
    };

    try {
      await imap.open();

      if (action === 'status') {
        const st = await imap.status('INBOX', ['MESSAGES', 'UNSEEN']);
        return { configured: true, address, unread: st.UNSEEN ?? 0, total: st.MESSAGES ?? 0 };
      }

      if (action === 'list') {
        const folder = folderOf(body.folder);
        const page = typeof body.page === 'number' && Number.isInteger(body.page) && body.page > 0 && body.page <= 10_000 ? body.page : 1;
        const unreadOnly = body.unread_only === true;
        const st = await imap.status('INBOX', ['UNSEEN']);
        const unread = st.UNSEEN ?? 0;
        const box = await boxFor(folder);
        const base = { configured: true, address, folder, page, pages: 0, total: 0, unread, uidvalidity: 0, messages: [] as Any[] };
        if (!box) return { ...base, folder_missing: true };
        const sel = await imap.select(box, true);
        base.uidvalidity = sel.uidvalidity;
        if (!sel.exists) return base;
        const uids = (await imap.uidSearch(unreadOnly ? 'UNSEEN UNDELETED' : 'UNDELETED')).sort((a, b) => b - a);
        const pages = Math.ceil(uids.length / PAGE_SIZE);
        const pick = uids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
        const recs = await imap.uidFetch(pick, `(UID FLAGS INTERNALDATE RFC822.SIZE ENVELOPE BODY.PEEK[HEADER.FIELDS (CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.${PREVIEW_BYTES}>)`);
        const messages = recs.sort((a, b) => b.uid - a.uid).map((r) => {
          const e = r.envelope;
          const hdr = r.sections['BODY[HEADER.FIELDS (CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]'] ?? new Uint8Array(0);
          const txt = r.sections['BODY[TEXT]'] ?? new Uint8Array(0);
          const mini = bytesToBin(hdr).replace(/(\r?\n)+$/, '') + '\r\n\r\n' + bytesToBin(txt);
          let preview = '', hasAtt = false;
          try { const p = parseMail(mini); preview = previewText(p.text); hasAtt = p.hasAttachments; } catch { /* fără previzualizare */ }
          const d = e?.date ? Date.parse(e.date.replace(/\s*\([^)]*\)\s*$/, '')) : NaN;
          const flags = r.flags.map((f) => f.toLowerCase());
          return {
            uid: r.uid,
            from: addrOut(e?.from[0]),
            to: (e?.to ?? []).slice(0, 5).map(addrOut),
            subject: decodeWords(e?.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
            date: Number.isFinite(d) ? new Date(d).toISOString() : r.internalDate || null,
            preview,
            seen: flags.includes('\\seen'),
            answered: flags.includes('\\answered'),
            flagged: flags.includes('\\flagged'),
            has_attachments: hasAtt,
            size: r.size,
          };
        });
        return { ...base, pages, total: uids.length, messages };
      }

      const folder = folderOf(body.folder);
      const box = await boxFor(folder);
      if (!box) throw new HttpError(404, 'not_found', MSG.notFound);

      if (action === 'get') {
        const uid = needUid(body);
        const sel = await imap.select(box, false);
        checkValidity(sel.uidvalidity);
        const [r] = await imap.uidFetch([uid], `(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[]<0.${MAX_MESSAGE_BYTES}>)`);
        if (!r) throw new HttpError(404, 'not_found', MSG.notFound);
        const p = parseMail(r.sections['BODY[]'] ?? new Uint8Array(0));
        const flags = r.flags.map((f) => f.toLowerCase());
        if (!flags.includes('\\seen') && !sel.readOnly) await imap.uidStore([uid], '+FLAGS', ['\\Seen']);
        return {
          message: {
            uid, folder, uidvalidity: sel.uidvalidity,
            subject: p.subject, from: p.from, to: p.to, cc: p.cc, reply_to: p.replyTo,
            date: p.date ?? (r.internalDate || null), message_id: p.messageId,
            text: p.text, text_from_html: p.textFromHtml, attachments: p.attachments,
            truncated: r.size > MAX_MESSAGE_BYTES, size: r.size,
            seen: true, answered: flags.includes('\\answered'),
          },
        };
      }

      if (action === 'reply') {
        const uid = needUid(body);
        const text = textField(body.body, 'Răspunsul', MAX_BODY);
        const sel = await imap.select(box, false);
        checkValidity(sel.uidvalidity);
        const [r] = await imap.uidFetch([uid], `(UID FLAGS BODY.PEEK[]<0.${MAX_MESSAGE_BYTES}>)`);
        if (!r) throw new HttpError(404, 'not_found', MSG.notFound);
        const p = parseMail(r.sections['BODY[]'] ?? new Uint8Array(0));
        // destinatarul: Reply-To, altfel expeditorul; dintr-un mesaj trimis de noi: primul destinatar
        const cand = folder === 'Sent' ? p.to : [...p.replyTo, ...(p.from ? [p.from] : [])];
        const target = cand.find((a) => EMAIL_RE.test(a.email) && a.email !== cfg.user);
        if (!target) throw new HttpError(400, 'no_recipient', 'Mesajul nu are o adresă la care să se poată răspunde.');
        const msgId = `${rand()}@${domain}`;
        const raw = buildPlainMessage({
          from: me, to: [{ name: target.name, email: target.email }], subject: replySubject(p.subject),
          text: replyText(text, p), date: new Date(now()), messageId: msgId,
          inReplyTo: p.messageId || undefined, references: replyReferences(p),
        });
        const saved = await sendAndSave(raw, [target.email], msgId);
        if (folder === 'INBOX') {
          try {
            if (imap.selected !== box) await imap.select(box, false);
            await imap.uidStore([uid], '+FLAGS', ['\\Answered', '\\Seen']);
          } catch { /* marcajul „răspuns” nu e esențial */ }
        }
        log(`mail-inbox: reply trimis (uid ${uid})`);
        return { sent: true, to: [target.email], subject: replySubject(p.subject), message_id: msgId, saved_to_sent: saved.saved, sent_folder: saved.box };
      }

      if (action === 'mark_unread' || action === 'mark_read') {
        const uid = needUid(body);
        const sel = await imap.select(box, false);
        checkValidity(sel.uidvalidity);
        const [r] = await imap.uidFetch([uid], '(UID FLAGS)');
        if (!r) throw new HttpError(404, 'not_found', MSG.notFound);
        await imap.uidStore([uid], action === 'mark_unread' ? '-FLAGS' : '+FLAGS', ['\\Seen']);
        return { uid, seen: action === 'mark_read' };
      }

      if (action === 'delete') {
        const uid = needUid(body);
        const { trash } = await boxes();
        if (!trash) throw new HttpError(409, 'no_trash', 'Nu am găsit dosarul Coș (Trash) în căsuță. Șterge mesajul din webmail.');
        const sel = await imap.select(box, false);
        checkValidity(sel.uidvalidity);
        const [r] = await imap.uidFetch([uid], '(UID FLAGS)');
        if (!r) throw new HttpError(404, 'not_found', MSG.notFound);
        await imap.uidMove([uid], trash);
        return { deleted: true, uid, trash };
      }

      // compose: mesaj nou către orice adresă validă
      const to = parseRecipients(body.to);
      const subject = cleanLine(textField(body.subject, 'Subiectul', 200));
      const text = textField(body.body, 'Mesajul', MAX_BODY);
      const msgId = `${rand()}@${domain}`;
      const raw = buildPlainMessage({ from: me, to: to.map((email) => ({ name: '', email })), subject, text, date: new Date(now()), messageId: msgId });
      const saved = await sendAndSave(raw, to, msgId);
      log(`mail-inbox: mesaj nou trimis (${to.length} destinatari)`);
      return { sent: true, to, subject, message_id: msgId, saved_to_sent: saved.saved, sent_folder: saved.box };
    } catch (e) {
      if (e instanceof ImapError) {
        log(`mail-inbox: ${action}: imap ${e.kind}: ${e.message}`.slice(0, 300));
        if (e.kind === 'auth') throw new HttpError(502, 'mail_auth', MSG.auth);
        if (e.kind === 'net' || e.kind === 'proto') throw new HttpError(502, 'mail_unavailable', MSG.net);
        throw new HttpError(502, 'mail_error', MSG.imap);
      }
      throw e;
    } finally {
      await imap.logout().catch(() => {});
    }
  });
}
