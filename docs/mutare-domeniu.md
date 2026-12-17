# Mutarea domeniului parintisicopiide10.com de pe Wix pe Vercel

Listă de verificare, în ordine. Azi domeniul arată site-ul Wix „Romina Smeu”, iar proiectul Vercel
`romina-crm` servește CRM-ul la `/` (`index.html`), portalul la `/portal.html` și site-ul nou la `/site.html`.

Redirecturile de la adresele vechi Wix sunt deja în `vercel.json` (vezi tabelul de la final). Ele nu
fac nimic până nu vine domeniul pe Vercel. **`/` nu se schimbă încă**: se schimbă abia în ziua mutării (pasul 3).

---

## 1. Înainte (obligatoriu): ce trebuie să nu mai depindă de Wix

- [ ] **Plățile abonamentelor.** STANDARD, FAMILY și Materiale educaționale se încasează azi prin Wix
  Pricing Plans + Wix Payments, cu plată recurentă. Abonații activi trebuie mutați pe noul procesator de
  plăți **înainte** de anularea Wix, altfel plățile lunare se opresc.
- [ ] **Vânzarea și livrarea ebook-urilor.** Cele 8 ebook-uri se vând și se livrează (descărcare) prin Wix Stores.
  E nevoie de o pagină de plată nouă și de o livrare nouă a fișierului după plată.
- [ ] **Linkurile de cumpărare din `site.html` (`LINKS`).** Toate 11 duc azi pe domeniul Wix:
  - abonamente → `/plans-pricing`: `standard`, `family`, `materiale`;
  - ebook-uri → `/product-page/...`: `carte-descopera-emotiile`, `carte-mara`, `carte-natalia`, `carte-40-idei`,
    `carte-60-idei`, `carte-mama-pilonul-1`, `carte-dragoste-de-lectura`, `carte-provocarea-30-zile`.

  După mutare, aceleași adrese ar fi prinse de redirecturile noastre (`/plans-pricing` → `/site.html#club`,
  `/product-page/*` → `/site.html#shop`), deci **nimeni n-ar mai putea cumpăra**. Se înlocuiesc în `LINKS`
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
2. **În `vercel.json`, „/” devine site-ul, iar CRM-ul se mută la `/admin`** (o singură schimbare, apoi deploy):
   ```json
   "rewrites": [
     { "source": "/", "destination": "/site.html" },
     { "source": "/admin", "destination": "/index.html" }
   ]
   ```
   **Atenție:** pe Vercel, un fișier existent are prioritate față de `rewrites`. Cât timp există `index.html` în
   rădăcină, `/` servește tot CRM-ul și regula pentru `/` de mai sus nu are niciun efect. De aceea, în același deploy:
   - redenumești `index.html` în `admin.html` și pui `"destination": "/admin.html"` la regula pentru `/admin`;
   - schimbi linkul din portal spre panou: `PANEL_URL='index.html'` devine `PANEL_URL='admin'`;
   - adaugi la `redirects` regula `{ "source": "/index.html", "destination": "/admin", "permanent": false }`, ca linkurile
     vechi spre CRM să meargă mai departe;
   - actualizezi testele: `mutare.test.js` verifică azi intenționat că `/` nu e atins, iar `lib.js` citește `index.html`.

   După deploy verifici pe adresa vercel.app, înainte de DNS, că `/` arată site-ul și `/admin` CRM-ul.
3. **Vercel:** proiectul `romina-crm` → Settings → Domains → adaugi `parintisicopiide10.com` și `www.parintisicopiide10.com`
   (unul principal, celălalt redirect spre el). Vercel arată exact înregistrările DNS cerute (A pentru domeniul
   simplu, CNAME pentru `www`); folosești valorile afișate acolo.
4. **DNS-ul:** unde e administrat domeniul (Wix sau registrarul unde a fost cumpărat):
   - fie schimbi doar înregistrările A/CNAME ale site-ului spre Vercel și **păstrezi MX/TXT** pentru email,
   - fie transferi domeniul la alt registrar (durează câteva zile; verifici condițiile de transfer), recreând **toate**
     înregistrările notate la pasul 1.
5. **Supabase → Authentication → URL Configuration:** Site URL = adresa nouă (de ex. `https://www.parintisicopiide10.com`);
   la Redirect URLs adaugi adresa nouă cu `/admin` și `/portal.html` (resetarea parolei din CRM trimite înapoi pe
   pagina de unde a fost cerută). Păstrezi și `romina-crm.vercel.app` până se termină tranziția.
6. **Supabase → Edge Functions → Secrets:** `PORTAL_ALLOWED_ORIGINS` include `https://www.parintisicopiide10.com`
   și `https://parintisicopiide10.com` (separate prin virgulă), pe lângă adresa vercel.app.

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
| `/home` | `/site.html` |
| `/despre`, `/about` (Clubul de Poveste) | `/site.html#club` |
| `/contact` | `/site.html#contact` |
| `/copy-of-clubul-de-poveste` (Materiale educaționale) | `/site.html#shop` |
| `/our-work`, `/programs`, `/challenges` | `/site.html#programe` |
| `/event-list` (fără evenimente) | `/site.html` |
| `/privacy-policy` | `/confidentialitate.html` |
| `/accessibility-statement` | `/accesibilitate.html` |
| `/plans-pricing` și `/plans-pricing/...` | `/site.html#club` |
| `/product-page/...` (8 ebook-uri), `/category/...` | `/site.html#shop` |
| `/blog`, `/blog/...` (categorii) | `/blog.html` |
| `/post/<slug>` (25 articole) | `/blog.html?p=<slug>` (același articol) |
| `/challenge-page/...` (programul online), `/schedule` | `/portal.html` |
| `/account/...`, `/profile/...` (zona de membri) | `/portal.html` |

**De știut:** blogul public e `blog.html` (lista) și `blog.html?p=<slug>` (articolul). Articolele se citesc din baza de
date prin funcțiile `public_blog_posts` / `public_blog_post` (migrarea `20261217120000_public_blog.sql`); fără migrare,
pagina arată „Nu am putut încărca articolele”. Pozele articolelor sunt încă pe Wix până se rulează funcția `blog-images`
(le copiază în bucketul public `blog`) — trebuie rulată ÎNAINTE de închiderea Wix.
