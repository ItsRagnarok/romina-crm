// Textul emailului „acces în portal” (fără nimic specific Deno, ca să poată fi testat și cu Node).
// CRM-ul (admin.html → Mesaje → Acces în portal) arată o previzualizare cu ACELEAȘI paragrafe (testul send-access-ui le compară).
// Emailul NU conține nicio parolă: are doar un link personal, de unică folosință, cu care părintele își alege singur parola.

export type Segment = 'activ' | 'expirat' | 'fara_abonament';

export const BRAND = 'Părinți și Copii de 10';
export const SUBJECT = 'Contul tău în noul portal Părinți și Copii de 10';
export const BUTTON = 'Intră în cont și alege-ți parola';
export const CONTACT_EMAIL = 'contact@parintisicopiide10.com';

const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

const MONTHS = ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie', 'august', 'septembrie', 'octombrie', 'noiembrie', 'decembrie'];
// „2026-12-31” → „31 decembrie 2026” (fără Intl, ca să iasă la fel peste tot)
export function roDate(iso: unknown): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  if (!m) return '';
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? ''} ${m[1]}`.trim();
}

// numele din salut: numele părintelui, curățat; fără nume → „Bună!”
export function greetingName(parent: unknown): string {
  // deno-lint-ignore no-control-regex
  return String(parent ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

export type EmailInput = { parent: string; email: string; segment: Segment; expires?: string | null; link: string; portalUrl: string; contact?: string };

// paragrafele emailului, în ordine (text simplu). Primul paragraf diferă după situația familiei.
export function emailParagraphs(i: EmailInput): string[] {
  const until = roDate(i.expires);
  const first = i.segment === 'activ'
    ? `Abonamentul tău este activ${until ? ` până pe ${until}` : ''}. Lecțiile, poveștile și materialele tale te așteaptă de acum în portalul nou.`
    : i.segment === 'expirat'
      ? `Abonamentul tău a expirat${until ? ` pe ${until}` : ''}, dar contul tău rămâne al tău: în portal vezi ce ai cumpărat, iar când vrei să reînnoiești abonamentul, găsești pașii în „Contul meu”.`
      : `Ți-am pregătit un cont în portalul nou. Acolo găsești e-book-urile cumpărate, articolele noastre și informații despre abonamente, dacă vrei să ni te alături.`;
  return [
    first,
    `${BRAND} are acum o casă nouă: un portal al familiei, mai simplu și mai sigur. Contul tău e deja făcut, cu adresa ${i.email}. Mai ai un singur pas: să-ți alegi parola.`,
    `Din motive de siguranță, linkul de mai jos se poate folosi o singură dată și expiră după un timp. Dacă a expirat, intră pe ${i.portalUrl} și apasă „Am uitat parola”: primești pe email un link nou.`,
  ];
}

export function buildEmail(i: EmailInput): { subject: string; text: string; html: string } {
  const name = greetingName(i.parent);
  const hello = name ? `Bună, ${name}!` : 'Bună!';
  const contact = i.contact || CONTACT_EMAIL;
  const paras = emailParagraphs(i);
  const text = [
    hello, '', paras[0], '', paras[1], '',
    `${BUTTON}:`, i.link, '',
    paras[2], '',
    `Ai întrebări? Scrie-ne la ${contact}.`, '',
    'Cu drag,', 'Romina Smeu', BRAND,
  ].join('\n');
  const p = (s: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:#3d3229">${esc(s)}</p>`;
  const html = `<!doctype html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(SUBJECT)}</title></head>
<body style="margin:0;padding:0;background:#f6efe6;font-family:Georgia,'Times New Roman',serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6efe6"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fffaf4;border-radius:16px;border:1px solid #eadcc8">
<tr><td style="padding:28px 28px 8px;font-family:Arial,Helvetica,sans-serif">
<div style="font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:#a2583a;margin-bottom:18px">${esc(BRAND)}</div>
<h1 style="margin:0 0 18px;font-size:22px;line-height:1.3;color:#3d3229;font-family:Georgia,'Times New Roman',serif">${esc(hello)}</h1>
${p(paras[0])}${p(paras[1])}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 22px"><tr><td style="border-radius:999px;background:#b5603d">
<a href="${esc(i.link)}" style="display:inline-block;padding:14px 26px;font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:999px">${esc(BUTTON)}</a></td></tr></table>
<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#6b5d50">${esc(paras[2])}</p>
<p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#8a7b6c;word-break:break-all">Dacă butonul nu merge, copiază adresa aceasta în browser: ${esc(i.link)}</p>
<p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#3d3229">Ai întrebări? Scrie-ne la <a href="mailto:${esc(contact)}" style="color:#a2583a">${esc(contact)}</a>.</p>
<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#3d3229">Cu drag,<br>Romina Smeu<br><span style="color:#8a7b6c">${esc(BRAND)}</span></p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject: SUBJECT, text, html };
}
