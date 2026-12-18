// Client IMAP minimal (fără biblioteci), pentru căsuța contact@ (mail-inbox). Conexiunea se injectează: index.ts dă
// Deno.connectTls (port 993, TLS implicit), testele dau un server IMAP fals. Fără nimic specific Deno aici.
//
// Ce știe: LOGIN, CAPABILITY, LIST, STATUS, SELECT / EXAMINE, UID SEARCH, UID FETCH (FLAGS, INTERNALDATE, RFC822.SIZE,
// ENVELOPE, BODY.PEEK[…]<parțial>), UID STORE, UID MOVE (sau COPY + \Deleted + UID EXPUNGE), APPEND, LOGOUT.
// Literalele {n} se citesc pe octeți (corpurile emailurilor pot avea orice set de caractere); fiecare citire are un termen
// (timeout) și o limită de mărime. Parola nu apare niciodată în erori.

export type Conn = {
  read(p: Uint8Array): Promise<number | null>;
  write(p: Uint8Array): Promise<number>;
  close(): void;
};
export type Connect = (host: string, port: number) => Promise<Conn>;
export type ImapConfig = { host: string; port: number; user: string; pass: string; timeoutMs?: number; maxLiteral?: number };

// un element dintr-un răspuns: atom / șir (string), literal (octeți), NIL (null) sau listă
export type Item = string | Uint8Array | null | Item[];
export type Untagged = { parts: (string | Uint8Array)[]; text: string };
export type CmdResult = { status: 'OK'; text: string; untagged: Untagged[] };
export type Mailbox = { name: string; delim: string; flags: string[] };
export type SelectInfo = { exists: number; uidvalidity: number; uidnext: number; readOnly: boolean };
export type FetchRec = {
  seq: number; uid: number; flags: string[]; internalDate: string; size: number;
  envelope: Envelope | null; sections: Record<string, Uint8Array>;
};
export type EnvAddr = { name: string; email: string };
export type Envelope = {
  date: string; subject: string; from: EnvAddr[]; sender: EnvAddr[]; replyTo: EnvAddr[];
  to: EnvAddr[]; cc: EnvAddr[]; bcc: EnvAddr[]; inReplyTo: string; messageId: string;
};

const enc = new TextEncoder();

export class ImapError extends Error {
  kind: 'auth' | 'no' | 'bad' | 'net' | 'proto';
  constructor(kind: 'auth' | 'no' | 'bad' | 'net' | 'proto', message: string) {
    super(message);
    this.kind = kind;
  }
}

// șir IMAP între ghilimele (sau literal, dacă are caractere care nu pot sta între ghilimele)
type Arg = string | { lit: Uint8Array };
export function quoted(s: string): Arg {
  // deno-lint-ignore no-control-regex
  if (/[\r\n\u0000]/.test(s) || /[^\x20-\x7e]/.test(s)) return { lit: enc.encode(s) };
  return '"' + s.replace(/["\\]/g, '\\$&') + '"';
}
const textOf = (x: Item): string => (x == null ? '' : typeof x === 'string' ? x : x instanceof Uint8Array ? utf8(x) : '');
function utf8(b: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('windows-1252').decode(b); }
}

// transformă un răspuns (bucăți de text + literale) în elemente, cu liste imbricate
export function parseItems(parts: (string | Uint8Array)[]): Item[] {
  const out: Item[] = [];
  const stack: Item[][] = [out];
  const top = () => stack[stack.length - 1];
  for (const p of parts) {
    if (p instanceof Uint8Array) { top().push(p); continue; }
    let i = 0;
    while (i < p.length) {
      const c = p[i];
      if (c === ' ') { i++; continue; }
      if (c === '(') { const l: Item[] = []; top().push(l); stack.push(l); i++; continue; }
      if (c === ')') { if (stack.length > 1) stack.pop(); i++; continue; }
      if (c === '"') {
        let s = '';
        i++;
        while (i < p.length && p[i] !== '"') { if (p[i] === '\\' && i + 1 < p.length) i++; s += p[i++]; }
        i++;
        top().push(s);
        continue;
      }
      let s = '', depth = 0;
      while (i < p.length) {
        const ch = p[i];
        if (depth === 0 && (ch === ' ' || ch === '(' || ch === ')' || ch === '"')) break;
        if (ch === '[') depth++;
        else if (ch === ']') depth = Math.max(0, depth - 1);
        s += ch;
        i++;
      }
      top().push(s.toUpperCase() === 'NIL' ? null : s);
    }
  }
  return out;
}

function envAddrs(x: Item): EnvAddr[] {
  if (!Array.isArray(x)) return [];
  return x.filter(Array.isArray).map((a) => {
    const l = a as Item[];
    const mailbox = textOf(l[2]), host = textOf(l[3]);
    return { name: textOf(l[0]), email: mailbox && host ? `${mailbox}@${host}`.toLowerCase() : '' };
  }).filter((a) => a.email || a.name);
}
export function parseEnvelope(x: Item): Envelope | null {
  if (!Array.isArray(x)) return null;
  return {
    date: textOf(x[0]), subject: textOf(x[1]), from: envAddrs(x[2]), sender: envAddrs(x[3]), replyTo: envAddrs(x[4]),
    to: envAddrs(x[5]), cc: envAddrs(x[6]), bcc: envAddrs(x[7]), inReplyTo: textOf(x[8]), messageId: textOf(x[9]),
  };
}

// „17-Jul-1996 02:44:25 -0700” → ISO
const MON: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
export function internalDateIso(s: string): string {
  const m = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})/.exec(s);
  if (!m || MON[m[2].toLowerCase()] === undefined) return '';
  const off = (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]));
  const t = Date.UTC(Number(m[3]), MON[m[2].toLowerCase()], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - off * 60_000;
  return new Date(t).toISOString();
}

// mulțime de UID-uri pentru comenzi: „3,5,7:9”
export function uidSet(uids: number[]): string {
  const u = [...new Set(uids.filter((x) => Number.isInteger(x) && x > 0))].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < u.length;) {
    let j = i;
    while (j + 1 < u.length && u[j + 1] === u[j] + 1) j++;
    out.push(j > i ? `${u[i]}:${u[j]}` : String(u[i]));
    i = j + 1;
  }
  return out.join(',');
}

export class ImapClient {
  private conn: Conn | null = null;
  private buf: Uint8Array = new Uint8Array(0);
  private tagN = 0;
  private cfg: ImapConfig;
  private connectFn: Connect;
  caps: Set<string> = new Set();
  selected = '';

  constructor(cfg: ImapConfig, connect: Connect) {
    this.cfg = cfg;
    this.connectFn = connect;
  }

  // ---------- citire ----------
  private async fill(deadline: number): Promise<void> {
    const left = deadline - Date.now();
    if (left <= 0) throw new ImapError('net', 'serverul IMAP nu răspunde');
    const chunk = new Uint8Array(16384);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const n = await Promise.race([
      this.conn!.read(chunk),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new ImapError('net', 'serverul IMAP nu răspunde')), left); }),
    ]).finally(() => clearTimeout(timer));
    if (n === null) throw new ImapError('net', 'serverul IMAP a închis conexiunea');
    const nb = new Uint8Array(this.buf.length + n);
    nb.set(this.buf);
    nb.set(chunk.subarray(0, n), this.buf.length);
    this.buf = nb;
  }
  private async readLine(deadline: number): Promise<Uint8Array> {
    while (true) {
      for (let i = 0; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          const line = this.buf.slice(0, i);
          this.buf = this.buf.slice(i + 2);
          return line;
        }
      }
      if (this.buf.length > 256_000) throw new ImapError('proto', 'rând IMAP prea lung');
      await this.fill(deadline);
    }
  }
  private async readBytes(n: number, deadline: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let got = 0;
    while (true) {
      const take = Math.min(n - got, this.buf.length);
      out.set(this.buf.subarray(0, take), got);
      got += take;
      this.buf = this.buf.slice(take);
      if (got >= n) return out;
      await this.fill(deadline);
    }
  }
  // un răspuns întreg: rândul + literalele lui ({n} la capăt de rând → n octeți → continuarea rândului)
  private async readResponse(): Promise<Untagged> {
    const deadline = Date.now() + (this.cfg.timeoutMs ?? 20_000);
    const parts: (string | Uint8Array)[] = [];
    let total = 0;
    const max = this.cfg.maxLiteral ?? 4_000_000;
    while (true) {
      const line = utf8(await this.readLine(deadline));
      const m = /\{(\d{1,10})\+?\}$/.exec(line);
      if (!m) { parts.push(line); break; }
      parts.push(line.slice(0, m.index));
      const n = Number(m[1]);
      total += n;
      if (n > max || total > max * 4) throw new ImapError('proto', 'răspuns IMAP prea mare');
      parts.push(await this.readBytes(n, deadline));
    }
    return { parts, text: parts.filter((p) => typeof p === 'string').join(' ') };
  }

  // ---------- scriere ----------
  private async write(b: Uint8Array): Promise<void> {
    let off = 0;
    while (off < b.length) off += await this.conn!.write(b.subarray(off));
  }

  // o comandă cu etichetă; argumentele literal așteaptă „+” de la server; întoarce răspunsurile fără etichetă
  async cmd(args: Arg[], what?: string): Promise<CmdResult> {
    if (!this.conn) throw new ImapError('net', 'nu există conexiune IMAP');
    const tag = 'A' + String(++this.tagN).padStart(3, '0');
    const name = what ?? (typeof args[0] === 'string' ? args[0].split(' ')[0] : 'CMD');
    const untagged: Untagged[] = [];
    let line = tag;
    for (const a of args) {
      if (typeof a === 'string') { line += ' ' + a; continue; }
      await this.write(enc.encode(`${line} {${a.lit.length}}\r\n`));
      line = '';
      while (true) {
        const r = await this.readResponse();
        if (r.text.startsWith('+')) break;
        if (r.text.startsWith(tag + ' ')) throw this.fail(name, r.text.slice(tag.length + 1));
        untagged.push(r);
      }
      await this.write(a.lit);
    }
    await this.write(enc.encode(line + '\r\n'));
    while (true) {
      const r = await this.readResponse();
      if (r.text.startsWith(tag + ' ')) {
        const rest = r.text.slice(tag.length + 1);
        if (/^OK\b/i.test(rest)) return { status: 'OK', text: rest.slice(2).trim(), untagged };
        throw this.fail(name, rest);
      }
      if (/^\* BYE\b/i.test(r.text) && name !== 'LOGOUT') { untagged.push(r); continue; }
      if (r.text.startsWith('+')) continue;
      untagged.push(r);
    }
  }
  private fail(name: string, rest: string): ImapError {
    const kind = /^NO\b/i.test(rest) ? (name === 'LOGIN' || /\[AUTHENTICATIONFAILED\]/i.test(rest) ? 'auth' : 'no') : 'bad';
    // nicio parte din comandă nu ajunge în mesaj (LOGIN are parola în argumente)
    return new ImapError(kind, `${name}: ${rest}`.replace(/\s+/g, ' ').slice(0, 240));
  }

  // ---------- sesiune ----------
  async open(): Promise<void> {
    if (this.conn) return;
    this.buf = new Uint8Array(0);
    try {
      this.conn = await this.connectFn(this.cfg.host, this.cfg.port);
    } catch (e) {
      throw new ImapError('net', `conectare IMAP eșuată: ${e instanceof Error ? e.message : String(e)}`.slice(0, 240));
    }
    try {
      const hi = await this.readResponse();
      if (/^\* BYE\b/i.test(hi.text)) throw new ImapError('net', 'serverul IMAP a refuzat conexiunea');
      if (!/^\* (OK|PREAUTH)\b/i.test(hi.text)) throw new ImapError('proto', 'salut IMAP nevalid');
      this.readCaps(hi.text);
      if (!/^\* PREAUTH/i.test(hi.text)) {
        if (this.caps.has('LOGINDISABLED')) throw new ImapError('auth', 'serverul nu permite LOGIN');
        const r = await this.cmd(['LOGIN', quoted(this.cfg.user), quoted(this.cfg.pass)], 'LOGIN');
        this.readCaps(r.text);
        for (const u of r.untagged) this.readCaps(u.text);
      }
      if (!this.caps.size) {
        const r = await this.cmd(['CAPABILITY']);
        for (const u of r.untagged) this.readCaps(u.text);
      }
    } catch (e) {
      this.abort();
      throw e;
    }
  }
  private readCaps(text: string): void {
    const m = /(?:^\* CAPABILITY |\[CAPABILITY )([^\]]*)/i.exec(text);
    if (m) this.caps = new Set(m[1].trim().toUpperCase().split(/\s+/));
  }

  async list(): Promise<Mailbox[]> {
    const r = await this.cmd(['LIST', '""', '"*"']);
    const out: Mailbox[] = [];
    for (const u of r.untagged) {
      if (!/^\* LIST /i.test(u.text)) continue;
      const it = parseItems(u.parts);
      const flags = Array.isArray(it[2]) ? (it[2] as Item[]).map((f) => textOf(f)) : [];
      out.push({ flags, delim: textOf(it[3]), name: textOf(it[4]) });
    }
    return out;
  }

  async status(mailbox: string, items = ['MESSAGES', 'UNSEEN', 'UIDNEXT', 'UIDVALIDITY']): Promise<Record<string, number>> {
    const r = await this.cmd(['STATUS', quoted(mailbox), `(${items.join(' ')})`]);
    const out: Record<string, number> = {};
    for (const u of r.untagged) {
      if (!/^\* STATUS /i.test(u.text)) continue;
      const it = parseItems(u.parts);
      const l = it.find(Array.isArray) as Item[] | undefined;
      for (let i = 0; l && i + 1 < l.length; i += 2) out[textOf(l[i]).toUpperCase()] = Number(textOf(l[i + 1]));
    }
    return out;
  }

  async select(mailbox: string, readOnly = false): Promise<SelectInfo> {
    const r = await this.cmd([readOnly ? 'EXAMINE' : 'SELECT', quoted(mailbox)]);
    const info: SelectInfo = { exists: 0, uidvalidity: 0, uidnext: 0, readOnly: readOnly || /\[READ-ONLY\]/i.test(r.text) };
    for (const u of r.untagged) {
      let m = /^\* (\d+) EXISTS/i.exec(u.text);
      if (m) info.exists = Number(m[1]);
      m = /\[UIDVALIDITY (\d+)\]/i.exec(u.text);
      if (m) info.uidvalidity = Number(m[1]);
      m = /\[UIDNEXT (\d+)\]/i.exec(u.text);
      if (m) info.uidnext = Number(m[1]);
    }
    this.selected = mailbox;
    return info;
  }

  async uidSearch(criteria: string): Promise<number[]> {
    const r = await this.cmd(['UID SEARCH ' + criteria], 'SEARCH');
    const out: number[] = [];
    for (const u of r.untagged) {
      const m = /^\* SEARCH\b(.*)$/i.exec(u.text);
      if (m) for (const x of m[1].trim().split(/\s+/)) if (/^\d+$/.test(x)) out.push(Number(x));
    }
    return out;
  }

  // items: de ex. „(UID FLAGS ENVELOPE BODY.PEEK[TEXT]<0.8192>)”; secțiunile vin în sections, cu cheia fără „.PEEK”
  async uidFetch(uids: number[], items: string): Promise<FetchRec[]> {
    const set = uidSet(uids);
    if (!set) return [];
    const r = await this.cmd([`UID FETCH ${set} ${items}`], 'FETCH');
    const out: FetchRec[] = [];
    for (const u of r.untagged) {
      const m = /^\* (\d+) FETCH /i.exec(typeof u.parts[0] === 'string' ? u.parts[0] : '');
      if (!m) continue;
      const it = parseItems(u.parts);
      const l = it.find(Array.isArray) as Item[] | undefined;
      if (!l) continue;
      const rec: FetchRec = { seq: Number(m[1]), uid: 0, flags: [], internalDate: '', size: 0, envelope: null, sections: {} };
      for (let i = 0; i + 1 < l.length; i += 2) {
        const k = textOf(l[i]).toUpperCase(), v = l[i + 1];
        if (k === 'UID') rec.uid = Number(textOf(v));
        else if (k === 'FLAGS') rec.flags = Array.isArray(v) ? v.map(textOf) : [];
        else if (k === 'INTERNALDATE') rec.internalDate = internalDateIso(textOf(v));
        else if (k === 'RFC822.SIZE') rec.size = Number(textOf(v)) || 0;
        else if (k === 'ENVELOPE') rec.envelope = parseEnvelope(v);
        else if (k.startsWith('BODY[') || k.startsWith('BINARY[')) {
          const key = k.replace(/<\d+>$/, '');
          rec.sections[key] = v instanceof Uint8Array ? v : enc.encode(typeof v === 'string' ? v : '');
        }
      }
      if (rec.uid) out.push(rec);
    }
    return out;
  }

  async uidStore(uids: number[], op: '+FLAGS' | '-FLAGS', flags: string[]): Promise<void> {
    const set = uidSet(uids);
    if (!set) return;
    await this.cmd([`UID STORE ${set} ${op}.SILENT (${flags.join(' ')})`], 'STORE');
  }

  // mută în alt dosar: MOVE dacă serverul îl are; altfel COPY + \Deleted + UID EXPUNGE (doar cu UIDPLUS, ca să nu ștergem
  // alte mesaje marcate \Deleted); fără UIDPLUS mesajul rămâne marcat \Deleted (listele îl ascund)
  async uidMove(uids: number[], dest: string): Promise<void> {
    const set = uidSet(uids);
    if (!set) return;
    if (this.caps.has('MOVE')) { await this.cmd([`UID MOVE ${set}`, quoted(dest)], 'MOVE'); return; }
    await this.cmd([`UID COPY ${set}`, quoted(dest)], 'COPY');
    await this.uidStore(uids, '+FLAGS', ['\\Deleted']);
    if (this.caps.has('UIDPLUS')) await this.cmd([`UID EXPUNGE ${set}`], 'EXPUNGE');
  }

  async append(mailbox: string, raw: Uint8Array, flags: string[] = ['\\Seen']): Promise<void> {
    await this.cmd(['APPEND', quoted(mailbox), `(${flags.join(' ')})`, { lit: raw }], 'APPEND');
  }

  async logout(): Promise<void> {
    if (!this.conn) return;
    try { await this.cmd(['LOGOUT']); } catch { /* nu contează */ }
    this.abort();
  }
  abort(): void {
    try { this.conn?.close(); } catch { /* deja închisă */ }
    this.conn = null;
    this.buf = new Uint8Array(0);
    this.selected = '';
  }
}

// dosarele speciale: întâi atributele SPECIAL-USE (\Sent, \Trash), apoi numele obișnuite din cPanel / Dovecot
export function findSpecial(boxes: Mailbox[], use: '\\Sent' | '\\Trash'): string {
  const byFlag = boxes.find((b) => b.flags.some((f) => f.toLowerCase() === use.toLowerCase()) && !b.flags.some((f) => /\\noselect|\\nonexistent/i.test(f)));
  if (byFlag) return byFlag.name;
  const names = use === '\\Sent'
    ? ['sent', 'inbox.sent', 'inbox/sent', 'sent items', 'inbox.sent items', 'sent messages', 'inbox.sent messages', 'trimise', 'inbox.trimise']
    : ['trash', 'inbox.trash', 'inbox/trash', 'deleted items', 'inbox.deleted items', 'deleted messages', 'inbox.deleted messages', 'cos', 'inbox.cos'];
  for (const n of names) {
    const b = boxes.find((x) => x.name.toLowerCase() === n && !x.flags.some((f) => /\\noselect|\\nonexistent/i.test(f)));
    if (b) return b.name;
  }
  return '';
}
