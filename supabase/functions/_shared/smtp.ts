// Client SMTP minimal (fără biblioteci), comun funcțiilor care trimit email prin găzduirea Hostico (cPanel):
// send-access (căsuța noreply@) și mail-inbox (răspunsurile din căsuța contact@, prin sendRaw). Transportul (conexiunea) se injectează.
// Doar TLS implicit, pe portul 465: Supabase Edge blochează conexiunile ieșire pe porturile 25 și 587.
// Fără nimic specific Deno aici: conexiunea vine din afară (index.ts dă Deno.connectTls; testele dau un server fals).
//
// Flux: 220 salut → EHLO → AUTH PLAIN (sau LOGIN, dacă serverul nu oferă PLAIN) → pentru fiecare email:
// MAIL FROM / RCPT TO / DATA → la final QUIT. O singură conexiune pentru tot lotul (găzduirile limitează conexiunile).

export type Conn = {
  read(p: Uint8Array): Promise<number | null>;
  write(p: Uint8Array): Promise<number>;
  close(): void;
};
export type Connect = (host: string, port: number) => Promise<Conn>;
export type SmtpConfig = { host: string; port: number; user: string; pass: string; heloName?: string; timeoutMs?: number };
export type Mail = { from: string; fromName: string; to: string; replyTo: string; subject: string; text: string; html: string };
export type SendResult = { ok: boolean; id?: string; code?: number; error?: string; temporary?: boolean };

const enc = new TextEncoder();
const dec = new TextDecoder();

export class SmtpError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// base64 pentru UTF-8 (fără Buffer/btoa pe șiruri non-latin1)
export function b64(s: string | Uint8Array): string {
  const bytes = typeof s === 'string' ? enc.encode(s) : s;
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
const wrap76 = (s: string) => s.replace(/.{1,76}/g, '$&\r\n');
// antet cu diacritice: =?UTF-8?B?...?= (în bucăți, ca nicio linie să nu fie prea lungă)
export function encodeWord(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const out: string[] = [];
  let cur = '';
  for (const ch of s) {
    if (enc.encode(cur + ch).length > 45) { out.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out.map((p) => `=?UTF-8?B?${b64(p)}?=`).join('\r\n ');
}
const cleanHeader = (s: string) => String(s).replace(/[\r\n]+/g, ' ').trim();

export function buildMime(m: Mail, opts: { date: Date; messageId: string; boundary: string }): string {
  const name = cleanHeader(m.fromName).replace(/["\\]/g, '');
  const head = [
    `From: ${name ? `${encodeWord(name)} ` : ''}<${cleanHeader(m.from)}>`,
    `To: <${cleanHeader(m.to)}>`,
    `Reply-To: <${cleanHeader(m.replyTo)}>`,
    `Subject: ${encodeWord(cleanHeader(m.subject))}`,
    `Date: ${opts.date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${opts.messageId}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    `Content-Type: multipart/alternative; boundary="${opts.boundary}"`,
  ];
  const part = (type: string, body: string) =>
    `--${opts.boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(body.replace(/\r?\n/g, '\r\n')))}`;
  return `${head.join('\r\n')}\r\n\r\n${part('text/plain', m.text)}${part('text/html', m.html)}--${opts.boundary}--\r\n`;
}

// liniile care încep cu „.” se dublează (RFC 5321 4.5.2); base64 nu are puncte, dar antetele ar putea
const dotStuff = (s: string) => s.replace(/(^|\r\n)\./g, '$1..');

export class SmtpClient {
  private conn: Conn | null = null;
  private buf = '';
  private cfg: SmtpConfig;
  private connect: Connect;
  constructor(cfg: SmtpConfig, connect: Connect) {
    this.cfg = cfg;
    this.connect = connect;
  }

  private async readReply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    const timeout = this.cfg.timeoutMs ?? 20_000;
    const deadline = Date.now() + timeout;
    while (true) {
      const i = this.buf.indexOf('\r\n');
      if (i >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        lines.push(line);
        if (/^\d{3}(?: |$)/.test(line)) return { code: Number(line.slice(0, 3)), text: lines.map((l) => l.slice(4)).join('\n') };
        if (!/^\d{3}-/.test(line)) throw new SmtpError(0, 'răspuns SMTP nevalid');
        continue;
      }
      if (this.buf.length > 64_000) throw new SmtpError(0, 'răspuns SMTP prea lung');
      const chunk = new Uint8Array(4096);
      const left = deadline - Date.now();
      if (left <= 0) throw new SmtpError(0, 'serverul SMTP nu răspunde');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const n = await Promise.race([
        this.conn!.read(chunk),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new SmtpError(0, 'serverul SMTP nu răspunde')), left); }),
      ]).finally(() => clearTimeout(timer));
      if (n === null) throw new SmtpError(0, 'serverul SMTP a închis conexiunea');
      this.buf += dec.decode(chunk.subarray(0, n), { stream: true });
    }
  }
  private async write(s: string): Promise<void> {
    const bytes = enc.encode(s);
    let off = 0;
    while (off < bytes.length) off += await this.conn!.write(bytes.subarray(off));
  }
  private async cmd(line: string, ok: number[]): Promise<{ code: number; text: string }> {
    await this.write(line + '\r\n');
    const r = await this.readReply();
    if (!ok.includes(r.code)) throw new SmtpError(r.code, `${line.split(' ')[0]}: ${r.code} ${r.text}`.slice(0, 300));
    return r;
  }

  async open(): Promise<void> {
    if (this.conn) return;
    this.buf = '';
    this.conn = await this.connect(this.cfg.host, this.cfg.port);
    try {
      const hi = await this.readReply();
      if (hi.code !== 220) throw new SmtpError(hi.code, `salut: ${hi.code} ${hi.text}`.slice(0, 300));
      const ehlo = await this.cmd(`EHLO ${this.cfg.heloName ?? 'localhost'}`, [250]);
      const auth = /^AUTH[ =](.*)$/im.exec(ehlo.text)?.[1]?.toUpperCase().split(/\s+/) ?? [];
      if (auth.includes('PLAIN') || !auth.includes('LOGIN')) {
        await this.cmd(`AUTH PLAIN ${b64(`\u0000${this.cfg.user}\u0000${this.cfg.pass}`)}`, [235]);
      } else {
        await this.cmd('AUTH LOGIN', [334]);
        await this.cmd(b64(this.cfg.user), [334]);
        await this.cmd(b64(this.cfg.pass), [235]);
      }
    } catch (e) {
      this.abort();
      // mesajul nu conține niciodată parola (AUTH apare doar ca nume de comandă)
      throw e instanceof SmtpError ? new SmtpError(e.code, e.message.replace(/^AUTH [A-Za-z0-9+/=]{6,}/, 'AUTH')) : e;
    }
  }

  async send(m: Mail, opts: { date: Date; messageId: string; boundary: string }): Promise<SendResult> {
    return await this.sendRaw(m.from, [m.to], buildMime(m, opts), opts.messageId);
  }

  // un mesaj deja construit (antete + corp, cu CRLF), către unul sau mai mulți destinatari; folosit și de mail-inbox
  // (răspunsurile din căsuța contact@, care au antetele lor: In-Reply-To, References)
  async sendRaw(from: string, to: string[], raw: string, id?: string): Promise<SendResult> {
    try {
      if (!to.length) throw new SmtpError(0, 'fără destinatar');
      await this.open();
      await this.cmd(`MAIL FROM:<${cleanHeader(from)}>`, [250]);
      for (const rcpt of to) await this.cmd(`RCPT TO:<${cleanHeader(rcpt)}>`, [250, 251]);
      await this.cmd('DATA', [354]);
      const body = raw.endsWith('\r\n') ? raw : raw + '\r\n';
      await this.write(dotStuff(body) + '.\r\n');
      const r = await this.readReply();
      if (r.code !== 250) throw new SmtpError(r.code, `DATA: ${r.code} ${r.text}`.slice(0, 300));
      return { ok: true, id, code: 250 };
    } catch (e) {
      const code = e instanceof SmtpError ? e.code : 0;
      // după o eroare, conexiunea nu mai e într-o stare sigură: o redeschidem la emailul următor
      this.abort();
      return { ok: false, code, error: e instanceof Error ? e.message.replace(/AUTH PLAIN \S+/g, 'AUTH PLAIN') : String(e), temporary: code === 0 || (code >= 400 && code < 500) };
    }
  }

  async close(): Promise<void> {
    if (!this.conn) return;
    try { await this.write('QUIT\r\n'); await this.readReply(); } catch { /* nu contează */ }
    this.abort();
  }
  private abort(): void {
    try { this.conn?.close(); } catch { /* deja închisă */ }
    this.conn = null;
    this.buf = '';
  }
}
