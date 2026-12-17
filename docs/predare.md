# Ce mai e de făcut — ghid complet

Starea la 17 decembrie 2026. Fiecare pas are: **unde intri**, **ce apeși**, **ce scrii**.
Cheile secrete (care încep cu `sk_`, `whsec_`, `re_` sau cheile Bunny) le pui **doar tu**, direct în Supabase. Nu le trimite în chat.

---

## 1. Unde suntem

| | Stare |
|---|---|
| Site nou + panou admin + portal părinți | **Publicate** pe https://romina-crm.vercel.app |
| Baza de date (Supabase) | Gata: date importate, portal pornit, înscrierea liberă oprită |
| Funcțiile de plată (Stripe) | Publicate, dar **nu merg** până pui cheile Stripe (pasul 3) |
| Butoanele de cumpărare de pe site | Duc încă la Wix, până la plata de test |
| Conturi pentru familiile vechi (din CRM) | Funcția nu e publicată încă (o public eu) |
| Videourile lecțiilor | Încă doar pe Wix (pasul 4, Bunny) |
| Articolele de blog | Copiate în baza de date, **dar nu apar pe site-ul nou** (le fac eu pagină) |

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
- **Website:** `https://romina-crm.vercel.app` (după mutarea pe domeniu: `https://parintisicopiide10.com`)
- **Support email / telefon:** cele ale Rominei

**După 3.1–3.4 îmi spui „gata Stripe”.** Fac plata de test de 1 leu și mut butoanele de pe Wix pe Stripe.

---

## 4. Bunny Stream (videourile, fără YouTube, fără descărcare)

1. Intri pe **https://bunny.net** → **Sign up** (email + parolă) → confirmi emailul.
2. În meniul din stânga: **Stream** → **+ Add Video Library**.
   - **Name:** `Romina - Lectii`
   - **Regiuni:** bifezi doar **Europe** (Frankfurt). E mai ieftin și mai rapid pentru România.
   - **Add Video Library**.
3. Intri în bibliotecă → **Security**:
   - **Enable Token Authentication** → **pornit**. Linkurile expiră și nu pot fi date mai departe.
   - **Allowed Domains / Referrers:** adaugi `romina-crm.vercel.app` și `parintisicopiide10.com`
   - **Block direct URL file access** → **pornit**
   - **Enable MP4 Fallback** → **oprit**. Astfel nu există un fișier .mp4 de descărcat.
4. Tot în bibliotecă → **Player**:
   - Opțional, **Watermark**: poza cu logo.
5. **Plata:** Bunny cere un card sau un credit inițial (Account → Billing). Pentru 30 GB costul e de câțiva euro pe lună.
6. Cheile, din bibliotecă → **API**:
   - **Video Library ID** (un număr)
   - **API Key**
   - Din **Security**: **Token Authentication Key**
7. Le pui în Supabase → Edge Functions → Secrets:
   - `BUNNY_LIBRARY_ID` = Video Library ID
   - `BUNNY_API_KEY` = API Key
   - `BUNNY_TOKEN_KEY` = Token Authentication Key

**După asta îmi spui „gata Bunny”.** Mut eu cele 76 de videouri din Wix direct în Bunny, le leg de lecții și pun playerul în portal.

---

## 5. Email (pentru „Am uitat parola”)

Fără pasul acesta, parola uitată o resetează Romina din CRM.

1. Intri pe **https://resend.com** → **Sign up**.
2. **Domains** → **Add domain** → `parintisicopiide10.com`. Resend îți arată 3–4 rânduri DNS. Le adaugi acolo unde e administrat domeniul: Wix → Domains sau firma de unde e cumpărat. Apoi apeși **Verify**.
3. **API Keys** → **Create API key** → Name: `supabase` → Permission: **Sending access** → copiezi cheia (`re_…`).
4. Supabase → **Authentication** → **Emails** → **SMTP Settings** → **Enable custom SMTP**:
   - Sender email: `contact@parintisicopiide10.com`
   - Sender name: `Părinți și copii de 10`
   - Host: `smtp.resend.com`
   - Port: `465`
   - Username: `resend`
   - Password: cheia `re_…`
   - **Save**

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
- [ ] Pagină de **blog** pe site-ul nou, cu cele 25 de articole, ca să nu se piardă nici articolele, nici pozițiile din Google
- [ ] După „gata Stripe”: plata de test de 1 leu, apoi butoanele site-ului trec pe Stripe
- [ ] După „gata Bunny”: mutarea celor 76 de videouri și playerul protejat în portal
- [ ] Contul de admin al Rominei
- [ ] Ștergerea conturilor de test (`demo.parinte@romina-crm.test`, familia „Părinte Demo”, `admin@romina-crm.test`) și a funcției ajutătoare `copy-product-images`
- [ ] Mutarea pe domeniu (pasul 8)

## 10. De verificat de Romina

- Paginile **Confidențialitate** și **Accesibilitate** sunt ciorne. Au 16 puncte marcate „DE VERIFICAT”: firma, CUI, emailul pentru cereri GDPR și alte câteva.
- Codul **ACCES10**: se aplică doar la prima lună sau la toate lunile? Acum e setat pe toate lunile, ca pe Wix.
