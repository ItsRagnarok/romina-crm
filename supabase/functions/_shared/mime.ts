// Citirea și scrierea emailurilor (MIME), fără biblioteci și fără nimic specific Deno (testele rulează și cu Node).
// Folosit de mail-inbox (căsuța contact@ în CRM).
//
// Citire: antete RFC 2047 (=?UTF-8?B?…?=, =?ISO-8859-2?Q?…?=, Windows-1250 — diacriticele românești), parametri RFC 2231
// (filename*=utf-8''…), quoted-printable / base64, multipart (alternative / mixed / related, imbricate), text/plain preferat,
// altfel text scos din HTML (fără etichete, scripturi sau stiluri). Atașamentele se listează doar ca nume + mărime.
// Totul ce iese de aici e TEXT SIMPLU: CRM-ul îl afișează escapat, niciodată ca HTML.
//
// Scriere: buildPlainMessage = un email text/plain UTF-8 (quoted-printable), cu In-Reply-To / References pentru răspunsuri.
//
// Intern, mesajul brut se ține ca „șir binar” (un caracter = un octet, latin1), ca limitele și decodările să fie exacte.

const enc = new TextEncoder();

export type Addr = { name: string; email: string };
export type Attachment = { name: string; size: number; type: string };
export type ParsedMail = {
  subject: string;
  from: Addr | null;
  to: Addr[];
  cc: Addr[];
  replyTo: Addr[];
  date: string | null;          // ISO
  messageId: string;            // fără < >
  inReplyTo: string;
  references: string[];
  text: string;                 // corpul, text simplu
  textFromHtml: boolean;        // corpul a fost scos din HTML (mesajul nu avea text/plain)
  attachments: Attachment[];
  hasAttachments: boolean;
};

export const MAX_TEXT = 100_000;   // caractere din corp întoarse CRM-ului
const MAX_PARTS = 200;
const MAX_DEPTH = 12;

// ---------- octeți / șiruri binare / seturi de caractere ----------
export function bytesToBin(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}
export function binToBytes(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

const CS_ALIAS: Record<string, string> = {
  utf8: 'utf-8', 'utf-8': 'utf-8', 'us-ascii': 'utf-8', ascii: 'utf-8', 'ansi_x3.4-1968': 'utf-8',
  latin1: 'iso-8859-1', latin2: 'iso-8859-2', 'iso8859-2': 'iso-8859-2', 'iso_8859-2': 'iso-8859-2', l2: 'iso-8859-2',
  cp1250: 'windows-1250', 'win-1250': 'windows-1250', 'x-cp1250': 'windows-1250', cp1252: 'windows-1252',
  'iso-8859-16': 'iso-8859-16', 'iso8859-16': 'iso-8859-16',
};
const decoders = new Map<string, TextDecoder>();
function decoder(label: string): TextDecoder {
  let d = decoders.get(label);
  if (!d) {
    try { d = new TextDecoder(label); } catch { d = new TextDecoder('windows-1252'); }
    decoders.set(label, d);
  }
  return d;
}
// decodare tolerantă: un set de caractere necunoscut → windows-1252; „us-ascii” cu octeți 8-bit → UTF-8 dacă e valid
export function decodeCharset(bytes: Uint8Array, charset?: string): string {
  const raw = String(charset ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '').replace(/\*.*$/, '');
  const label = CS_ALIAS[raw] ?? (raw || 'utf-8');
  if (label === 'utf-8') return utf8OrLatin(bytes);
  if (label === 'iso-8859-16') return latin10(bytes);
  return decoder(label).decode(bytes);
}
// ISO-8859-16 (latin-10, „româna corectă”: Ș ș Ț ț cu virgulă) nu există în toate runtime-urile: tabel propriu
const L10: Record<number, string> = {
  0xa1: 'Ą', 0xa2: 'ą', 0xa3: 'Ł', 0xa4: '€', 0xa5: '„', 0xa6: 'Š', 0xa8: 'š', 0xaa: 'Ș', 0xac: 'Ź', 0xae: 'ź', 0xaf: 'Ż',
  0xb2: 'Č', 0xb3: 'ł', 0xb4: 'Ž', 0xb5: '”', 0xb8: 'ž', 0xb9: 'č', 0xba: 'ș', 0xbc: 'Œ', 0xbd: 'œ', 0xbe: 'Ÿ', 0xbf: 'ż',
  0xc3: 'Ă', 0xc5: 'Ć', 0xd0: 'Đ', 0xd1: 'Ń', 0xd5: 'Ő', 0xd7: 'Ś', 0xd8: 'Ű', 0xdd: 'Ę', 0xde: 'Ț', 0xe3: 'ă', 0xe5: 'ć',
  0xf0: 'đ', 0xf1: 'ń', 0xf5: 'ő', 0xf7: 'ś', 0xf8: 'ű', 0xfd: 'ę', 0xfe: 'ț',
};
function latin10(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += L10[b] ?? String.fromCharCode(b);
  return s;
}
// UTF-8 dacă octeții sunt UTF-8 valid; altfel windows-1252 (texte vechi fără set de caractere declarat)
function utf8OrLatin(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return decoder('windows-1252').decode(bytes); }
}
const has8bit = (s: string) => /[\x80-\xff]/.test(s);

// ---------- antete ----------
// RFC 2047: cuvintele codate vecine (separate doar de spații) se lipesc; octeții cuvintelor vecine cu același set de
// caractere se decodează împreună (un caracter UTF-8 poate fi rupt între două cuvinte)
const EW = /=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g;
export function decodeWords(input: string): string {
  const s = String(input ?? '');
  if (!s.includes('=?')) return s;
  type Seg = { cs?: string; bin?: string; text?: string };
  const segs: Seg[] = [];
  let last = 0;
  for (const m of s.matchAll(EW)) {
    const between = s.slice(last, m.index);
    const prev = segs[segs.length - 1];
    if (between && !(prev?.cs !== undefined && /^\s+$/.test(between))) segs.push({ text: between });
    const cs = m[1].toLowerCase().replace(/\*.*$/, '');
    let bin = '';
    if (m[2].toUpperCase() === 'B') bin = b64ToBin(m[3]);
    else bin = m[3].replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16)));
    const p = segs[segs.length - 1];
    if (p && p.cs === cs) p.bin += bin;
    else segs.push({ cs, bin });
    last = (m.index ?? 0) + m[0].length;
  }
  if (last < s.length) segs.push({ text: s.slice(last) });
  return segs.map((g) => (g.cs !== undefined ? decodeCharset(binToBytes(g.bin ?? ''), g.cs) : g.text ?? '')).join('');
}

// valoarea unui antet: despăturită, octeții 8-bit nedeclarați citiți ca UTF-8 (sau latin), FĂRĂ RFC 2047 (adresele se
// despart întâi, apoi se decodează numele — un nume decodat poate conține virgule)
export function headerRaw(bin: string | undefined): string {
  if (bin == null) return '';
  const v = bin.replace(/\r?\n[ \t]+/g, ' ');
  return has8bit(v) ? utf8OrLatin(binToBytes(v)) : v;
}
// valoarea unui antet ca text: headerRaw + RFC 2047
export function headerText(bin: string | undefined): string {
  // deno-lint-ignore no-control-regex
  return decodeWords(headerRaw(bin)).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
}

export type Headers = Map<string, string[]>;   // nume mic → valori brute (binar), în ordine
export function parseHeaders(block: string): Headers {
  const h: Headers = new Map();
  const lines = block.split(/\r?\n/);
  let cur = '';
  const flush = () => {
    const i = cur.indexOf(':');
    if (i > 0) {
      const k = cur.slice(0, i).trim().toLowerCase();
      if (/^[\x21-\x39\x3b-\x7e]+$/.test(k)) { const a = h.get(k) ?? []; a.push(cur.slice(i + 1).replace(/^[ \t]+/, '')); h.set(k, a); }
    }
    cur = '';
  };
  for (const l of lines) {
    if (/^[ \t]/.test(l) && cur) cur += '\r\n' + l;
    else { if (cur) flush(); cur = l; }
  }
  if (cur) flush();
  return h;
}
const first = (h: Headers, k: string) => h.get(k)?.[0];

// împarte un mesaj (binar) în antete + corp
export function splitMessage(bin: string): { head: string; body: string } {
  const m = /\r?\n\r?\n/.exec(bin);
  if (!m) return { head: bin, body: '' };
  if (m.index === 0 && !/^[^\r\n]*:/.test(bin)) return { head: '', body: bin.slice(m[0].length) };
  return { head: bin.slice(0, m.index), body: bin.slice(m.index + m[0].length) };
}

// Content-Type / Content-Disposition: valoarea + parametrii (cu RFC 2231: name*=utf-8''…, name*0*=…, name*1*=…)
export function parseParams(value: string): { value: string; params: Record<string, string> } {
  const v = String(value ?? '').replace(/\r?\n[ \t]+/g, ' ');
  const parts: string[] = [];
  let cur = '', q = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (q) {
      if (c === '\\' && i + 1 < v.length) { cur += c + v[++i]; continue; }
      if (c === '"') q = false;
      cur += c;
    } else if (c === '"') { q = true; cur += c; } else if (c === ';') { parts.push(cur); cur = ''; } else cur += c;
  }
  parts.push(cur);
  const main = (parts.shift() ?? '').trim().toLowerCase();
  const raw: Record<string, { v: string; ext: boolean }[]> = {};
  const simple: Record<string, string> = {};
  for (const p of parts) {
    const i = p.indexOf('=');
    if (i < 0) continue;
    let k = p.slice(0, i).trim().toLowerCase();
    let val = p.slice(i + 1).trim();
    if (val.startsWith('"')) val = val.slice(1, val.endsWith('"') ? -1 : undefined).replace(/\\(.)/g, '$1');
    const m = /^([^*]+)\*(\d+)?(\*)?$/.exec(k);
    if (m) {
      k = m[1];
      const idx = m[2] === undefined ? 0 : Number(m[2]);
      (raw[k] ??= [])[idx] = { v: val, ext: m[2] === undefined ? true : !!m[3] };
    } else simple[k] = decodeWords(has8bit(val) ? utf8OrLatin(binToBytes(val)) : val);
  }
  const params: Record<string, string> = { ...simple };
  for (const [k, segs] of Object.entries(raw)) {
    let cs = '', bin = '';
    segs.forEach((s, n) => {
      if (!s) return;
      let v = s.v;
      if (s.ext) {
        if (n === 0) { const mm = /^([^']*)'[^']*'(.*)$/.exec(v); if (mm) { cs = mm[1]; v = mm[2]; } }
        v = v.replace(/%([0-9A-Fa-f]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16)));
      }
      bin += v;
    });
    params[k] = decodeCharset(binToBytes(bin), cs || 'utf-8');
  }
  return { value: main, params };
}

// adrese: „Nume <a@b.ro>”, „"Pop, Ana" <a@b.ro>”, „a@b.ro”, „a@b.ro (Nume)”, grupuri „Echipa: a@b.ro, c@d.ro;”
export function parseAddressList(input: string): Addr[] {
  const s = String(input ?? '');
  const items: string[] = [];
  let cur = '', q = false, angle = 0, paren = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '\\' && i + 1 < s.length) { cur += c + s[++i]; continue; } if (c === '"') q = false; cur += c; continue; }
    if (c === '"') q = true;
    else if (c === '<') angle++;
    else if (c === '>') angle = Math.max(0, angle - 1);
    else if (c === '(') paren++;
    else if (c === ')') paren = Math.max(0, paren - 1);
    else if ((c === ',' || c === ';') && !angle && !paren) { items.push(cur); cur = ''; continue; }
    else if (c === ':' && !angle && !paren && !/@/.test(cur)) { cur = ''; continue; }   // „Grup:” — numele grupului se ignoră
    cur += c;
  }
  items.push(cur);
  const out: Addr[] = [];
  for (let it of items) {
    it = it.trim();
    if (!it) continue;
    let name = '', email = '';
    const a = /<([^<>]*)>/.exec(it);
    if (a) {
      email = a[1];
      name = it.slice(0, a.index).trim();
    } else {
      const c = /\(([^()]*)\)/.exec(it);
      if (c) name = c[1];
      email = it.replace(/\([^()]*\)/g, '').trim();
    }
    name = name.replace(/^"(.*)"$/s, '$1').replace(/\\(.)/g, '$1').trim();
    email = email.trim().replace(/^mailto:/i, '');
    if (!/^[^\s@<>]+@[^\s@<>]+$/.test(email)) { if (!a && !name && !email.includes('@')) name = email; email = ''; }
    if (!email && !name) continue;
    out.push({ name: decodeWords(name).replace(/\s+/g, ' ').trim().slice(0, 200), email: email.toLowerCase().slice(0, 254) });
    if (out.length >= 100) break;
  }
  return out.filter((x) => x.email || x.name);
}

const msgIds = (v: string) => [...String(v ?? '').matchAll(/<([^<>\s]{1,250})>/g)].map((m) => m[1]);

// ---------- corpuri ----------
export function b64ToBin(s: string): string {
  let t = String(s ?? '').replace(/[^A-Za-z0-9+/]/g, '');
  // fără padding sau tăiat: completăm („xx” → „xx==”), un singur caracter rămas nu înseamnă nimic
  if (t.length % 4 === 1) t = t.slice(0, -1);
  t += '='.repeat((4 - (t.length % 4)) % 4);
  try { return atob(t); } catch { return ''; }
}
export function qpToBin(s: string): string {
  return String(s ?? '').replace(/[ \t]+(\r?\n)/g, '$1').replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16)));
}
function decodeBody(bin: string, cte: string): string {
  const e = String(cte ?? '').trim().toLowerCase();
  if (e === 'base64') return b64ToBin(bin);
  if (e === 'quoted-printable') return qpToBin(bin);
  return bin;
}

const NAMED: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", laquo: '«', raquo: '»', bdquo: '„', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', sbquo: '‚', ndash: '–', mdash: '—', hellip: '…', bull: '•', middot: '·', euro: '€', copy: '©',
  reg: '®', trade: '™', deg: '°', shy: '', zwnj: '', zwj: '', acirc: 'â', Acirc: 'Â', icirc: 'î', Icirc: 'Î', abreve: 'ă',
  Abreve: 'Ă', scedil: 'ş', Scedil: 'Ş', tcedil: 'ţ', Tcedil: 'Ţ', scaron: 'š', Scaron: 'Š', eacute: 'é', egrave: 'è',
  agrave: 'à', aacute: 'á', ouml: 'ö', uuml: 'ü', auml: 'ä', times: '×', ensp: ' ', emsp: ' ', thinsp: ' ',
};
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,10});/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(n) || n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '';
      return String.fromCodePoint(n);
    }
    return NAMED[e] ?? NAMED[e.toLowerCase()] ?? m;
  });
}

// HTML → text simplu (pentru emailurile fără text/plain). Nu păstrează nicio etichetă: rezultatul se afișează ca text.
export function htmlToText(html: string): string {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?(-->|$)/g, ' ');
  s = s.replace(/<(script|style|head|title|template|noscript|svg|xml|object|iframe)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ');
  s = s.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ').replace(/<![^>]*>/g, ' ');
  s = s.replace(/<br\b[^>]*>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '\n• ');
  s = s.replace(/<\/?(p|div|tr|table|tbody|thead|ul|ol|h[1-6]|blockquote|section|article|header|footer|pre|hr|dl|dt|dd)\b[^>]*>/gi, '\n');
  s = s.replace(/<\/t[dh]\s*>/gi, ' ');
  s = s.replace(/<[a-z\/!?][^>]*>/gi, '');
  s = s.replace(/[<>]/g, (c) => (c === '<' ? '‹' : '›'));   // ce a rămas din etichete rupte nu mai arată a etichetă
  s = decodeEntities(s);
  return tidyText(s.replace(/[ \t\f\v\u00a0]+/g, ' '));
}

// curățenie: fără caractere de control, fără spații la capăt de rând, cel mult un rând gol la rând
export function tidyText(s: string): string {
  return String(s ?? '')
    .replace(/\r\n?/g, '\n')
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b\u2028\u2029\ufeff]/g, '')
    .split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

type Walk = { plain: string[]; html: string[]; att: Attachment[]; parts: number };
function walk(bin: string, w: Walk, depth: number, defType = 'text/plain'): void {
  if (++w.parts > MAX_PARTS || depth > MAX_DEPTH) return;
  const { head, body } = splitMessage(bin);
  const h = parseHeaders(head);
  const ct = parseParams(headerFieldBin(h, 'content-type') || defType);
  const type = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(ct.value) ? ct.value : 'text/plain';
  const cd = parseParams(headerFieldBin(h, 'content-disposition') || '');
  const cte = headerFieldBin(h, 'content-transfer-encoding') || '';
  if (type.startsWith('multipart/')) {
    const b = ct.params.boundary;
    if (!b) { w.plain.push(decodeCharset(binToBytes(body), 'utf-8')); return; }
    const parts = splitMultipart(body, b);
    // în multipart/alternative se citesc toate variantele; textul se alege la sfârșit (text/plain are întâietate)
    const sub = type === 'multipart/digest' ? 'message/rfc822' : 'text/plain';
    for (const p of parts) walk(p, w, depth + 1, sub);
    return;
  }
  // deno-lint-ignore no-control-regex
  const filename = String(cd.params.filename ?? ct.params.name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const isAtt = cd.value === 'attachment' || !!filename || !(type === 'text/plain' || type === 'text/html');
  const decoded = decodeBody(body, cte);
  if (isAtt) {
    if (w.att.length < 50) {
      const name = (filename || (type === 'message/rfc822' ? 'mesaj atașat.eml' : 'atașament')).replace(/[\\/]/g, '_').slice(0, 200);
      w.att.push({ name, size: decoded.length, type });
    }
    return;
  }
  const text = decodeCharset(binToBytes(decoded), ct.params.charset);
  if (type === 'text/html') w.html.push(text);
  else w.plain.push(text);
}
// valoarea brută (binar, despăturită) a unui antet de structură
function headerFieldBin(h: Headers, k: string): string {
  return (first(h, k) ?? '').replace(/\r?\n[ \t]+/g, ' ').trim();
}
export function splitMultipart(body: string, boundary: string): string[] {
  const lines = body.split(/\r?\n/);
  const parts: string[] = [];
  let cur: string[] | null = null;
  const open = '--' + boundary;
  for (const l of lines) {
    if (l.startsWith(open)) {
      const rest = l.slice(open.length);
      if (rest.startsWith('--')) { if (cur) parts.push(cur.join('\r\n')); cur = null; return parts; }
      if (/^[ \t]*$/.test(rest)) { if (cur) parts.push(cur.join('\r\n')); cur = []; continue; }
    }
    if (cur) cur.push(l);
  }
  if (cur) parts.push(cur.join('\r\n'));   // mesaj tăiat (limita de mărime): ce avem
  return parts;
}

// mesajul întreg (octeți sau șir binar) → câmpurile de afișat, text simplu
export function parseMail(raw: Uint8Array | string): ParsedMail {
  const bin = typeof raw === 'string' ? raw : bytesToBin(raw);
  const { head } = splitMessage(bin);
  const h = parseHeaders(head);
  const w: Walk = { plain: [], html: [], att: [], parts: 0 };
  walk(bin, w, 0);
  const plain = tidyText(w.plain.join('\n\n'));
  let text = plain, fromHtml = false;
  if (!plain && w.html.length) { text = htmlToText(w.html.join('\n')); fromHtml = true; }
  const dateRaw = headerText(first(h, 'date'));
  const t = dateRaw ? Date.parse(dateRaw.replace(/\s*\([^)]*\)\s*$/, '')) : NaN;
  const ct = parseParams(headerFieldBin(h, 'content-type'));
  return {
    subject: headerText(first(h, 'subject')).slice(0, 500),
    from: parseAddressList(headerRaw(first(h, 'from')))[0] ?? null,
    to: parseAddressList(headerRaw((h.get('to') ?? []).join(', '))),
    cc: parseAddressList(headerRaw((h.get('cc') ?? []).join(', '))),
    replyTo: parseAddressList(headerRaw(first(h, 'reply-to'))),
    date: Number.isFinite(t) ? new Date(t).toISOString() : null,
    messageId: msgIds(first(h, 'message-id') ?? '')[0] ?? '',
    inReplyTo: msgIds(first(h, 'in-reply-to') ?? '')[0] ?? '',
    references: msgIds((h.get('references') ?? []).join(' ')).slice(-30),
    text: text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '\n…' : text,
    textFromHtml: fromHtml,
    attachments: w.att,
    hasAttachments: w.att.length > 0 || ct.value === 'multipart/mixed',
  };
}

// previzualizare scurtă: fără rânduri citate („> …”) și fără „On … wrote:”, spațiile strânse
export function previewText(text: string, n = 160): string {
  const lines = String(text ?? '').split('\n').filter((l) => !/^\s*>/.test(l));
  let s = lines.join(' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/\s*(On|În|Pe|La) [\s\S]{4,120}?(wrote|a scris)\s*:.*$/i, '').trim();
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

// ---------- scriere ----------
const hex2 = (b: number) => '=' + b.toString(16).toUpperCase().padStart(2, '0');
// quoted-printable (RFC 2045): rânduri de cel mult 76 de caractere, soft line breaks, spații finale codate
export function qpEncode(text: string): string {
  return String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map((line) => {
    const bytes = enc.encode(line);
    let out = '', cur = '';
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      let t: string;
      if (b >= 33 && b <= 126 && b !== 61) t = String.fromCharCode(b);
      else if ((b === 32 || b === 9) && i < bytes.length - 1) t = String.fromCharCode(b);
      else t = hex2(b);
      if (i === 0 && b === 46) t = hex2(b);   // „.” la început de rând: codat (pe lângă dot-stuffing)
      if (cur.length + t.length > 75) { out += cur + '=\r\n'; cur = ''; }
      cur += t;
    }
    return out + cur;
  }).join('\r\n');
}

const B64 = (s: string) => {
  const bytes = enc.encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
};
// antet cu diacritice: =?UTF-8?B?…?= în bucăți scurte (aceeași regulă ca în smtp.ts)
export function encodeHeaderWord(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const out: string[] = [];
  let cur = '';
  for (const ch of s) {
    if (enc.encode(cur + ch).length > 45) { out.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out.map((p) => `=?UTF-8?B?${B64(p)}?=`).join('\r\n ');
}
// deno-lint-ignore no-control-regex
export const cleanLine = (s: unknown) => String(s ?? '').replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
export function formatAddr(a: Addr): string {
  const name = cleanLine(a.name).replace(/["\\]/g, '').slice(0, 120);
  const email = cleanLine(a.email);
  if (!name) return `<${email}>`;
  return /^[\x20-\x7e]*$/.test(name) ? `"${name}" <${email}>` : `${encodeHeaderWord(name)} <${email}>`;
}
// „References: <a> <b> …” pe mai multe rânduri (fiecare id pe rândul lui)
const fold = (ids: string[]) => ids.map((id) => `<${id}>`).join('\r\n ');

export type OutMail = {
  from: Addr; to: Addr[]; cc?: Addr[]; subject: string; text: string;
  date: Date; messageId: string; inReplyTo?: string; references?: string[];
};
export function buildPlainMessage(m: OutMail): string {
  const head = [
    `From: ${formatAddr(m.from)}`,
    `To: ${m.to.map(formatAddr).join(',\r\n ')}`,
    ...(m.cc?.length ? [`Cc: ${m.cc.map(formatAddr).join(',\r\n ')}`] : []),
    `Subject: ${encodeHeaderWord(cleanLine(m.subject))}`,
    `Date: ${m.date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${cleanLine(m.messageId)}>`,
    ...(m.inReplyTo ? [`In-Reply-To: <${cleanLine(m.inReplyTo)}>`] : []),
    ...(m.references?.length ? [`References: ${fold(m.references.map(cleanLine))}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
  ];
  return `${head.join('\r\n')}\r\n\r\n${qpEncode(m.text)}\r\n`;
}

// subiectul răspunsului: „Re: …” o singură dată (și peste „RE:”, „Fwd:” rămâne)
export function replySubject(s: string): string {
  const t = cleanLine(s);
  if (/^(re|ra|răsp|aw)\s*(\[\d+\])?\s*:/i.test(t)) return t.replace(/^[^:]+:\s*/, 'Re: ');
  return t ? `Re: ${t}` : 'Re: mesajul tău';
}
// lanțul References al răspunsului: References originale (sau In-Reply-To) + Message-ID-ul original, cel mult 20
export function replyReferences(p: { messageId: string; references: string[]; inReplyTo: string }): string[] {
  const base = p.references.length ? p.references : p.inReplyTo ? [p.inReplyTo] : [];
  const all = [...base, p.messageId].filter(Boolean);
  const uniq = all.filter((x, i) => all.indexOf(x) === i);
  return uniq.length > 20 ? [uniq[0], ...uniq.slice(-19)] : uniq;
}
// textul citat: „> ” în fața fiecărui rând, cel mult ~400 de rânduri
export function quoteText(text: string, maxLines = 400): string {
  const lines = tidyText(text).split('\n');
  const q = lines.slice(0, maxLines).map((l) => (l.startsWith('>') ? '>' + l : '> ' + l).replace(/ +$/, ''));
  if (lines.length > maxLines) q.push('> […]');
  return q.join('\n');
}
