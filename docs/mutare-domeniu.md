# Mutarea domeniului parintisicopiide10.com de pe Wix pe Vercel

Listă de verificare, în ordine. Azi domeniul arată site-ul Wix „Romina Smeu”. Proiectul Vercel `romina-crm`
servește deja schema finală (vezi „Adresele” mai jos): site-ul nou la `/`, CRM-ul la `/admin`, portalul la `/portal.html`.

Redirecturile de la adresele vechi Wix sunt deja în `vercel.json` (vezi tabelul de la final). Ele nu
fac nimic până nu vine domeniul pe Vercel.

## Adresele (schema din `vercel.json`)

| Adresa | Ce servește | Cum |
|---|---|---|
| `/` | site-ul public | fișierul `index.html` (fost `site.html`), fără nicio regulă |
| `/site.html` | → `/` | redirect permanent (308); parametrii (`?plata=…`) și ancora (`#club`) se păstrează |
| `/admin` | CRM-ul | rewrite spre fișierul `admin.html` (fost `index.html`); `/admin.html` merge și direct |
| `/index.html` | → `/admin` | redirect temporar (307), pentru linkurile vechi spre CRM. Nu atinge `/`: redirecturile se potrivesc pe adresa cerută, iar `/` nu e `/index.html` |
| `/portal.html`, `/blog.html`, `/plata.html`, `/plata-reusita.html`, … | paginile lor | fișierele, neschimbate |

Pe Vercel, redirecturile se aplică primele, apoi fișierele existente, apoi `rewrites`. De aceea site-ul e chiar
`index.html` (nu un rewrite al lui `/`): merge la fel și pe orice server static local. Linkurile vechi spre CRM date
înainte de mutare (`romina-crm.vercel.app/`, de ex. un link de resetare a parolei) ajung acum pe site; site-ul trimite
mai departe spre `/admin` orice adresă cu token Supabase (`#access_token=…` / `#error_code=…`).

---

## 1. Înainte (obligatoriu): ce trebuie să nu mai depindă de Wix

- [ ] **Plățile abonamentelor.** STANDARD, FAMILY și Materiale educaționale se încasează azi prin Wix
  Pricing Plans + Wix Payments, cu plată recurentă. Abonații activi trebuie mutați pe noul procesator de
  plăți **înainte** de anularea Wix, altfel plățile lunare se opresc.
- [ ] **Vânzarea și livrarea ebook-urilor.** Cele 8 ebook-uri se vând și se livrează (descărcare) prin Wix Stores.
  E nevoie de o pagină de plată nouă și de o livrare nouă a fișierului după plată.
- [ ] **Linkurile de cumpărare din `index.html`, site-ul (`LINKS`).** Toate 11 duc azi pe domeniul Wix:
  - abonamente → `/plans-pricing`: `standard`, `family`, `materiale`;
  - ebook-uri → `/product-page/...`: `carte-descopera-emotiile`, `carte-mara`, `carte-natalia`, `carte-40-idei`,
    `carte-60-idei`, `carte-mama-pilonul-1`, `carte-dragoste-de-lectura`, `carte-provocarea-30-zile`.

  După mutare, aceleași adrese ar fi prinse de redirecturile noastre (`/plans-pricing` → `/#club`,
  `/product-page/*` → `/#shop`), deci **nimeni n-ar mai putea cumpăra**. Se înlocuiesc în `LINKS`
  cu linkurile noului procesator de plăți înainte de schimbarea DNS-ului.
- [ ] **Videoclipurile.** Cele 76 de videoclipuri (~30 GB, majoritatea înregistrări Zoom) sunt doar pe Wix
  (`video.wixstatic.com`), iar lecțiile video ale programului online trimit la ele. Le muți pe o
  platformă video și actualizezi linkurile din lecții. Pozele și PDF-urile sunt deja în bucketul `wix-media` din Supabase.
- [ ] **Emailul pe domeniu (de verificat, nu presupus).** În Wix → Domenii → parintisicopiide10.com → Înregistrări DNS,
  verifici dacă există înregistrări **MX** (adică o căsuță de email pe domeniu, de ex. Google Workspace luat
  prin Wix) și notezi **toate** înregistrările: MX, TXT (SPF, DKIM, DMARC, verificări Google/Facebook), CNAME.
  Toate trebuie recreate identic la noul DNS, altfel emailul se oprește.
- [ ] **Ultimul import din Wix.** Importul oamenilor și plăților e idempotent: îl rulezi încă o dată chiar
  înainte de anulare, ca să prindă plățile noi. Verifici și progresul lecțiilor din programul online.

## 2. Ce descarci manual din Wix (nu se poate prin API)

- [ ] **Facturile** (Wix Invoices, versiunea veche: API-ul nu le poate exporta). Din panoul Wix → Facturi, PDF-urile.
- [ ] **Conversațiile din Inbox** (API-ul nu le poate lista pe toate). Exporți sau salvezi conversațiile importante.
- [ ] **Videoclipurile** (vezi pasul 1), din Media Manager.
- [ ] Exporturile pentru arhivă: membri, comenzi, abonamente, contacte, campaniile de email (CSV din panoul Wix).

## 3. Ziua mutării

1. **Cu o zi înainte:** scazi TTL-ul înregistrărilor DNS (de ex. la 300 s), ca schimbarea să se vadă repede.
2. **„/” e deja site-ul, iar CRM-ul e la `/admin`** (făcut în cod: `index.html` → `admin.html`, `site.html` → `index.html`,
   redirecturile `/site.html` → `/` și `/index.html` → `/admin`, rewrite-ul `/admin` → `/admin.html`, `PANEL_URL='admin'`
   în portal, `CANCEL_PATH = '/'` în `stripe-checkout`). Înainte de DNS verifici pe adresa vercel.app că `/` arată
   site-ul, `/admin` CRM-ul, iar `/site.html#club` și `/index.html` duc unde trebuie. Funcția `stripe-checkout` se
   republică (anularea întoarce pe `/?plata=anulata`; până atunci, vechiul `/site.html?plata=anulata` merge prin redirect).
3. **Vercel:** proiectul `romina-crm` → Settings → Domains → adaugi `parintisicopiide10.com` și `www.parintisicopiide10.com`
   (unul principal, celălalt redirect spre el). Vercel arată exact înregistrările DNS cerute (A pentru domeniul
   simplu, CNAME pentru `www`); folosești valorile afișate acolo.
4. **DNS-ul:** unde e administrat domeniul (Wix sau registrarul unde a fost cumpărat):
   - fie schimbi doar înregistrările A/CNAME ale site-ului spre Vercel și **păstrezi MX/TXT** pentru email,
   - fie transferi domeniul la alt registrar (durează câteva zile; verifici condițiile de transfer), recreând **toate**
     înregistrările notate la pasul 1.
5. **Supabase → Authentication → URL Configuration:** Site URL = `https://www.parintisicopiide10.com`;
   la Redirect URLs adaugi `https://www.parintisicopiide10.com/admin`, `https://www.parintisicopiide10.com/admin.html`
   și `https://www.parintisicopiide10.com/portal.html` (resetarea parolei din CRM trimite înapoi pe pagina de unde a fost
   cerută). Păstrezi și adresele `https://romina-crm.vercel.app/…` (cu `/admin` și `/admin.html`) până se termină tranziția.
6. **Supabase → Edge Functions → Secrets:** `ALLOWED_ORIGINS` și `PORTAL_ALLOWED_ORIGINS` includ
   `https://www.parintisicopiide10.com` și `https://parintisicopiide10.com` (separate prin virgulă), pe lângă adresa vercel.app.

## 4. Verificări după mutare

- [ ] `https://www.parintisicopiide10.com/` arată site-ul nou; `/admin` deschide CRM-ul; `/portal.html` portalul.
- [ ] Câteva adrese vechi duc unde trebuie (cod 308): `/privacy-policy`, `/post/...`, `/product-page/...`, `/plans-pricing`, `/account/...`.
- [ ] Formularul „Rezervă prima ședință gratuită” ajunge în CRM; login în CRM și în portal; adăugarea unui părinte (funcția `parent-access`).
- [ ] Butoanele de cumpărare duc la noul procesator de plăți (nu înapoi pe site).
- [ ] Emailul pe domeniu: trimiți și primești un mesaj de test.
- [ ] Google Search Console: adaugi și verifici proprietatea pentru noul site.

## 5. Ce anulezi în Wix și când

Abia după ce totul de mai sus merge de cel puțin 1–2 săptămâni și **nu mai există niciun abonament activ încasat prin Wix**:

1. Abonamentele și produsele din Wix (oprești vânzarea, apoi abonamentele rămase).
2. Planul Premium al site-ului.
3. Separat, verifici în Wix → Abonamente ce mai e plătit acolo: domeniul, căsuța de email, aplicații.
   Domeniul și emailul le anulezi **ultimele**, doar după ce sunt transferate sau nu mai depind de Wix.

---

## Redirecturile din `vercel.json` (adresele vechi Wix)

Lista paginilor a fost citită din Wix pe 2026-12-14 (paginile statice, redirecturile Wix existente, aplicațiile).
Toate sunt permanente (308).

| Adresa veche Wix | Duce la |
|---|---|
| `/home` | `/` |
| `/despre`, `/about` (Clubul de Poveste) | `/#club` |
| `/contact` | `/#contact` |
| `/copy-of-clubul-de-poveste` (Materiale educaționale) | `/#shop` |
| `/our-work`, `/programs`, `/challenges` | `/#programe` |
| `/event-list` (fără evenimente) | `/` |
| `/privacy-policy` | `/confidentialitate.html` |
| `/accessibility-statement` | `/accesibilitate.html` |
| `/plans-pricing` și `/plans-pricing/...` | `/#club` |
| `/product-page/...` (8 ebook-uri), `/category/...` | `/#shop` |
| `/blog`, `/blog/...` (categorii) | `/blog.html` |
| `/post/<slug>` (25 articole) | `/blog.html?p=<slug>` (același articol) |
| `/challenge-page/...` (programul online), `/schedule` | `/portal.html` |
| `/account/...`, `/profile/...` (zona de membri) | `/portal.html` |

**De știut:** blogul public e `blog.html` (lista) și `blog.html?p=<slug>` (articolul). Articolele se citesc din baza de
date prin funcțiile `public_blog_posts` / `public_blog_post` (migrarea `20261217120000_public_blog.sql`); fără migrare,
pagina arată „Nu am putut încărca articolele”. Pozele articolelor sunt încă pe Wix până se rulează funcția `blog-images`
(le copiază în bucketul public `blog`) — trebuie rulată ÎNAINTE de închiderea Wix.
