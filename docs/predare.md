# Ce mai e de făcut — ghid complet

Starea la 17 decembrie 2026. Fiecare pas are: **unde intri**, **ce apeși**, **ce scrii**.
Cheile secrete (care încep cu `sk_`, `whsec_`, cheile Bunny sau parola căsuței de email) le pui **doar tu**, direct în Supabase. Nu le trimite în chat.

---

## 1. Unde suntem

| | Stare |
|---|---|
| Site nou + panou admin + portal părinți | **Publicate** pe https://www.parintisicopiide10.com (site la `/`, panoul la `/admin`, portalul la `/portal.html`); merge și pe romina-crm.vercel.app |
| Domeniul | DNS-ul din Wix arată spre Vercel; transferul la Hostico e în curs (gata ~22–24 dec.). La Hostico trebuie puse aceleași rânduri: A `@` → `76.76.21.21`, CNAME `www` → `cname.vercel-dns.com` |
| Baza de date (Supabase) | Gata: date importate, portal pornit, înscrierea liberă oprită |
| Funcțiile de plată (Stripe) | Publicate, dar **nu încasează** până pui cheile Stripe și webhook-ul (pasul 3) |
| Butoanele de cumpărare de pe site | Duc pe pagina noastră de plată (`plata.html`), nu mai duc la Wix |
| Conturi pentru familiile vechi (din CRM) | Create (84 de familii). Accesul se trimite pe email din CRM → Mesaje → „Acces în portal” după pasul 5 (până atunci butonul doar simulează) |
| Videourile lecțiilor | În Bunny Stream (76/76), redate protejat în CRM și în portal |
| Articolele de blog | Publicate pe `/blog.html` (25 de articole, 3 comentarii); pozele se copiază din CRM → Setări → Integrări → Blog → „Copiază pozele blogului” |
---

## 2. Ce a rămas pe Wix — verificare completă

Site-ul real e **„Romina Smeu”** (parintisicopiide10.com). Am comparat direct cu Wix:

| Pe Wix | Transferat? |
|---|---|
| Familii / membri (84) | ✅ |
| Contacte (88) | ✅ |
| Comenzi și plăți (170, 22.963 lei) | ✅ |
| Abonamente (89 comenzi de plan) | ✅ |
| Produse: 8 e-book-uri + 3 abonamente | ✅ (și create în Stripe, cu poze) |
| Cupoane (4) | ✅ |
| Programul online: 13 secțiuni, 150 de lecții | ✅ |
| Progres la lecții (64) și înscrieri (65) | ✅ |
| Poze și PDF-uri (207 fișiere) | ✅ |
| Formulare de contact, campanii de email | ✅ |
| Blog: 25 de articole + 3 comentarii | ✅ în bază / ❌ **nu sunt afișate pe site-ul nou** |
| Evenimente | Nu există niciunul |
| **Videouri (76, ~30 GB)** | ❌ — pasul 4 (Bunny) |
| **Facturile vechi** | ❌ — Wix nu le dă prin API: le descarci tu (pasul 7) |
| **Conversațiile din Inbox** | ❌ — la fel, le exporți tu (pasul 7) |
| Parolele membrilor Wix | Nu se pot muta (Wix nu le dă nimănui). Familiile primesc cont nou: din CRM sau după plată |

Al doilea site din contul Wix, **„Parinti de 10”**, e o ciornă nepublicată. Are doar conținut de șablon, în engleză (3 articole, 3 servicii, 3 programe), deci nu e nimic de mutat. Confirmă-mi doar că nu e al vostru acolo nimic real.

---

## 3. Stripe + Supabase (plățile)

### 3.1 Cheia secretă Stripe
1. Intri pe https://dashboard.stripe.com → **Developers** → **API keys**.
2. La **Secret key** apeși **Reveal** și o copiezi (începe cu `sk_live_`).
3. Intri pe https://supabase.com/dashboard → proiectul **Romina DB** → **Edge Functions** → **Secrets** → **Add new secret**:
   - Name: `STRIPE_SECRET_KEY`
   - Value: cheia copiată

### 3.2 Webhook-ul (Stripe anunță plățile)
1. Stripe → **Developers** → **Webhooks** → **Add endpoint**.
2. **Endpoint URL:** `https://ccsuzpxjfplzqlherzjh.supabase.co/functions/v1/stripe-webhook`
3. **Select events** → bifezi exact acestea:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `charge.refunded`
4. **Add endpoint**. Apoi, în pagina webhook-ului, la **Signing secret** → **Reveal** → copiezi (`whsec_…`).
5. Supabase → Edge Functions → Secrets → **Add new secret**:
   - Name: `STRIPE_WEBHOOK_SECRET`
   - Value: secretul copiat

### 3.3 Portalul de abonament (clientele își schimbă cardul / anulează)
1. Stripe → **Settings** → **Billing** → **Customer portal** → **Activate**.
2. Bifezi: **Update payment methods**, **View invoice history**, **Cancel subscriptions** (la final de perioadă).
3. **Save**.

### 3.4 Datele firmei din Stripe
Stripe → **Settings** → **Business** → **Public details**:
- **Website:** `https://romina-crm.vercel.app` (după mutarea pe domeniu: `https://www.parintisicopiide10.com`)
- **Support email / telefon:** cele ale Rominei

**După 3.1–3.4 îmi spui „gata Stripe”.** Fac plata de test de 1 leu și mut butoanele de pe Wix pe Stripe.

---

## 4. Bunny Stream (videourile, fără YouTube, fără descărcare)

Tu pui **o singură cheie**. Biblioteca video, setările de siguranță (linkuri care expiră, fără descărcare, doar de pe
site-ul tău) și importul celor 76 de videouri le face CRM-ul (vezi `docs/bunny.md`).

1. Intri pe **https://bunny.net** → **Sign up** (email + parolă) → confirmi emailul.
2. **Plata:** Bunny cere un card sau un credit inițial (Account → Billing). Pentru 30 GB costul e de câțiva euro pe lună.
3. Cheia contului: sus-dreapta, contul tău → **Account settings** → **API** → **API Key** → o copiezi.
   (E cheia **contului**, nu a unei biblioteci. Nu creezi nicio bibliotecă: o creează CRM-ul.)
4. O pui în Supabase → **Edge Functions** → **Secrets** → **Add new secret**:
   - Name: `BUNNY_API_KEY`
   - Value: cheia copiată la pasul 3

**După asta îmi spui „gata Bunny”.** Eu public funcțiile, apăs „Configurează Bunny” (biblioteca „Romina - Lectii” se creează și se securizează singură), mut cele 76 de videouri din Wix direct în Bunny, le leg de lecții și pun playerul în portal.

---

## 5. Email (acces în portal, „Am uitat parola”, căsuța contact@ în CRM)

Emailurile automate (accesul în portal, „Am uitat parola”) pleacă de la **noreply@parintisicopiide10.com**, cu numele
„Părinți și Copii de 10”. Răspunsurile ajung la **contact@parintisicopiide10.com**, căsuța reală pe care o citește adminul —
acum și direct din CRM (**Mesaje** → **Căsuța contact@**). Totul merge prin găzduirea de la Hostico, fără alt serviciu.

1. **Căsuțele (Hostico → cPanel → Email Accounts → Create):**
   - `noreply@parintisicopiide10.com`, cu o parolă lungă (o păstrezi, îți trebuie la pașii 2 și 3);
   - `contact@parintisicopiide10.com`, căsuța pe care o citești.
2. **Secretele în Supabase** (proiectul **Romina DB** → **Edge Functions** → **Secrets**). Serverul Hostico e
   `glc58.hostico.ro` (SMTP pe portul 465 cu TLS, IMAP pe 993). Sunt deja puse:
   - `SMTP_HOST` = `glc58.hostico.ro`
   - `SMTP_PORT` = `465`
   - `SMTP_USER` = `noreply@parintisicopiide10.com`
   - `MAIL_FROM` = `Părinți și Copii de 10 <noreply@parintisicopiide10.com>`
   - `MAIL_REPLY_TO` = `contact@parintisicopiide10.com`
   - `IMAP_HOST`, `IMAP_PORT`, `CONTACT_USER` (pentru căsuța contact@ în CRM, pasul următor)

   **Rămân două, pe care le pui tu** (**Add new secret**):
   - Name: `SMTP_PASS`, Value: parola căsuței noreply@. Până există, trimiterea accesului în portal doar simulează.
   - Name: `CONTACT_PASS`, Value: parola căsuței contact@. Până există, căsuța contact@ din CRM arată „Căsuța nu e conectată
     încă” și butoanele de răspuns doar simulează. Dacă schimbi vreodată parola căsuței în cPanel, o schimbi și aici.
3. **„Am uitat parola” din portal** — Supabase → **Authentication** → **Emails** → **SMTP Settings** → **Enable custom SMTP**:
   - Sender email: `noreply@parintisicopiide10.com`
   - Sender name: `Părinți și Copii de 10`
   - Host: `glc58.hostico.ro`, Port: `465`
   - Username: `noreply@parintisicopiide10.com`, Password: parola căsuței noreply@
   - **Save**. Tot aici, la **Email OTP Expiration**, recomand `86400` (linkurile țin 24 de ore, nu o oră).
4. **Ca emailurile să nu ajungă în Spam:** cPanel → **Email Deliverability** → la domeniu apeși **Manage** și vezi rândurile
   **SPF** și **DKIM** (și MX, dacă lipsește). Le adaugi acolo unde e administrat DNS-ul domeniului (după transfer: Hostico)
   și aștepți până cPanel le arată cu bifă verde. Recomand și un rând **DMARC**: `_dmarc` TXT `v=DMARC1; p=none; rua=mailto:contact@parintisicopiide10.com`.
5. Îmi spui **„gata email”**: public funcția `send-access` și migrarea `20261218150000_access_emails.sql`, trimit un email de test
   pe o adresă fictivă de-a noastră, apoi trimiți tu accesul familiilor din CRM → **Mesaje** → **Acces în portal**
   (grupuri: „Au acces acum”, „Au avut abonament, expirat”, „N-au avut abonament”, „Toți”) sau din fișa familiei → „Trimite acces pe email”.
   Emailurile pleacă pe rând, câte unul la ~2 secunde, cel mult 30 pe apăsare (CRM-ul continuă singur cu restul).
6. Îmi spui **„gata contact”** după ce ai pus `CONTACT_PASS`: public funcția `mail-inbox` (fără migrare: nu scrie nimic în baza
   de date). Din acel moment, în CRM → **Mesaje** → **Căsuța contact@**:
   - vezi emailurile primite (cele necitite îngroșate; numărul lor apare și lângă „Mesaje” în meniu) și pe cele din **Trimise**;
   - deschizi un email (se marchează citit, ca în webmail); dacă expeditorul are același email ca o familie din CRM, apare
     „Familia …”, iar un clic deschide fișa ei;
   - **răspunzi** din casetă: răspunsul pleacă de la contact@, cu emailul original citat dedesubt, și se pune și în dosarul
     Trimise, deci îl vezi și în webmail; **Mesaj nou** scrie oricui (cel mult 10 adrese);
   - **Marchează necitit** și **Mută în Coș** (îl recuperezi din webmail, dosarul Coș / Trash).
   Emailurile se arată doar ca text (fără imagini sau linkuri active), ca nimic din ele să nu poată rula în CRM. Atașamentele
   apar cu nume și mărime; le deschizi din webmail. Totul rămâne și în webmail-ul Hostico, exact ca până acum.

În email nu apare nicio parolă: părintele primește un link personal, de unică folosință, și își alege singur parola.

---

## 6. Contul Rominei în panoul de admin

Trimite-mi **emailul Rominei**. Îi fac contul de admin. Contul de test `admin@romina-crm.test` îl șterg după predare.

---

## 7. Înainte de închiderea Wix (le faci tu, din panoul Wix)

1. **Facturile:** Wix → **Billing & Payments** → **Invoices** → le descarci (PDF) și le păstrezi într-un folder.
2. **Inbox:** Wix → **Inbox** → conversațiile importante le salvezi (export sau capturi).
3. **Domeniul:** verifici dacă `parintisicopiide10.com` e cumpărat prin Wix. Dacă da, nu îl anula: ori îl transferi, ori schimbi doar DNS-ul (pasul 8).
4. **Abonamentele active din Wix (3 familii):** le anunți să se reaboneze pe site-ul nou. După ce plătesc pe Stripe, le anulezi abonamentul din Wix.

---

## 8. Mutarea pe domeniu (ziua „D”)

Ghidul pe pași e în `docs/mutare-domeniu.md`. Pe scurt:
1. Eu: mut panoul de admin la `/admin` și site-ul de prezentare devine prima pagină.
2. Tu: în Vercel → proiectul **romina-crm** → **Settings** → **Domains** → **Add** → `parintisicopiide10.com` și `www.parintisicopiide10.com`.
3. Tu: la administratorul domeniului schimbi DNS-ul cu ce arată Vercel. De obicei: un rând **A** `76.76.21.21` și un rând **CNAME** `www` → `cname.vercel-dns.com`.
4. Eu: actualizez adresele permise în Supabase și Stripe, apoi verificăm împreună.
5. Abia apoi: Wix → **Unpublish** site, iar după 1–2 săptămâni fără probleme, anulezi planul Wix.

---

## 9. Ce fac eu (fără să ai tu ceva de făcut)

- [ ] Public funcția pentru conturile familiilor vechi (butonul „Acces portal” din CRM) și setez adresele permise ale site-ului
- [ ] După „gata email”: migrarea `20261218150000_access_emails.sql` + funcția `send-access`, apoi un email de test
- [ ] După „gata contact”: funcția `mail-inbox` (căsuța contact@ în CRM), apoi un răspuns de test către o adresă fictivă de-a noastră
- [x] Pagină de **blog** pe site-ul nou (`blog.html`), cu cele 25 de articole și comentariile vizibile; `/post/<slug>` duce la același articol
- [ ] Migrarea `20261217120000_public_blog.sql` + funcția `blog-images` (copiază pozele blogului de pe Wix în Supabase), înainte de închiderea Wix
- [ ] După „gata Stripe”: plata de test de 1 leu, apoi butoanele site-ului trec pe Stripe
- [ ] După „gata Bunny”: mutarea celor 76 de videouri și playerul protejat în portal
- [ ] Contul de admin al Rominei
- [ ] Ștergerea conturilor de test (`demo.parinte@romina-crm.test`, familia „Părinte Demo”, `admin@romina-crm.test`) și a funcției ajutătoare `copy-product-images`
- [ ] Mutarea pe domeniu (pasul 8)

## 10. De verificat de Romina

- Paginile **Confidențialitate** și **Accesibilitate** sunt ciorne. Au 16 puncte marcate „DE VERIFICAT”: firma, CUI, emailul pentru cereri GDPR și alte câteva.
- Codul **ACCES10**: se aplică doar la prima lună sau la toate lunile? Acum e setat pe toate lunile, ca pe Wix.
