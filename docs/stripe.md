# Plăți online cu Stripe

Stripe înlocuiește plățile prin Wix: abonamentele lunare (STANDARD, FAMILY, Materiale educaționale) și cele
8 e-book-uri, în lei (RON). Acest document descrie ce s-a construit, cum e protejat și **pașii pe care îi face
proprietarul**. Nicio cheie Stripe nu stă în cod, în HTML sau în chat: toate se pun în Supabase, ca secrete.

> Stadiu: codul și migrările sunt scrise și testate local. **Nimic nu e aplicat sau publicat încă**:
> migrările nu sunt rulate pe Romina DB, funcțiile nu sunt publicate, nu există cont / chei Stripe.
> Interfața e legată de funcții, dar **oprită**: în `index.html` (site-ul) și `portal.html` comutatorul `PAY` e pe `'wix'`, deci
> site-ul și portalul se comportă exact ca înainte (pagina `plata.html` există, dar nimic nu trimite încă spre ea).
> Se trece pe `'stripe'` la pasul 3.14, după testul complet.

---

## 1. Cum funcționează

```
index.html (site) „Alege … / Cumpără acum” ──▶ plata.html?produs=<cheie>   (produsul, emailul, numele, eventual un cod)
                                          │ „Plătește”: POST {offer_id, email, name, coupon?}
                                          ▼
                                     stripe-checkout ──▶ pagina de plată Stripe (checkout.stripe.com)
                                          │ verifică în Romina DB: oferta, prețul, codul de reducere (stripe_coupon_check)
                                                                       │ plătește
                                                                       ▼
Stripe ──eveniment semnat──▶ stripe-webhook ──▶ Romina DB: payments, members, stripe_subscriptions, activity
                                                                       │
după plată: plata-reusita.html?plata=ok&tip=…&session_id=… ──▶ stripe-checkout-status (e-book) ──▶ link de 10 minute spre PDF
plată anulată: plata.html?produs=<cheie>&plata=anulata (sau /?plata=anulata, site-ul) ──▶ mesaj discret, nimic încasat
portal.html „Gestionează abonamentul” ──▶ stripe-portal ──▶ Stripe Customer Portal (card, facturi, anulare)
CRM (admin) ──▶ stripe-sync-products ──▶ creează în Stripe produsele și prețurile din offers, salvează id-urile
```

| Fișier | Rol |
|---|---|
| `plata.html` | pagina de plată (un card mic): produsul, emailul, numele, „Ai un cod de reducere?”, acordul, un singur buton „Plătește”; trimite cererea la `stripe-checkout` și duce pe pagina Stripe |
| `supabase/migrations/20261215120000_stripe_coupon_check.sql` | funcția `stripe_coupon_check()`: regula codurilor de reducere, verificată pe server (doar service_role) |
| `supabase/migrations/20261215110000_stripe_portal.sql` | funcția `portal_stripe()`: portalul află dacă familia are client Stripe (fără id-uri Stripe în browser) |
| `plata-reusita.html` | pagina de după plată: e-book → butonul de descărcare; abonament → pașii următori |
| `supabase/migrations/20261215100000_stripe.sql` | coloane noi, tabelele `stripe_events` și `stripe_subscriptions`, funcțiile `stripe_*` (doar service_role) |
| `supabase/functions/stripe-checkout/` | creează sesiunea de plată Stripe pentru o ofertă (cu email, nume și cod de reducere verificat în CRM) |
| `supabase/functions/stripe-webhook/` | primește evenimentele Stripe și le scrie în CRM |
| `supabase/functions/stripe-portal/` | „Gestionează abonamentul” pentru părintele logat |
| `supabase/functions/stripe-checkout-status/` | pagina de succes: verifică plata e-book-ului și dă linkul de descărcare |
| `supabase/functions/stripe-create-account/` | pagina de succes: clienta își alege parola și primește contul de portal (o singură dată, cu emailul din plată, în cel mult 72 de ore de la plată) |
| `supabase/functions/stripe-sync-products/` | doar admin: pune oferta din CRM în Stripe |
| `supabase/functions/_shared/stripe-common.ts`, `stripe-records.ts` | cod comun (CORS, erori, citirea obiectelor Stripe) |

Biblioteca e fixată: `npm:stripe@23.2.0`, cu versiunea de API `2026-11-18.endive`. O actualizare se face
deliberat, după ce se rulează din nou testele.

### Ce se scrie în CRM

| Eveniment Stripe | Efect în Romina DB |
|---|---|
| `checkout.session.completed` (abonament) | familia e găsită (după cont de portal, client Stripe sau email) sau **creată**; i se leagă clientul Stripe |
| `invoice.paid` (prima lună și fiecare reînnoire) | o încasare `abonament` (suma plătită, prețul de listă, reducerea, codul), `plan` = abonamentul, `expires` = sfârșitul perioadei plătite (ora României) |
| `checkout.session.completed` / `async_payment_succeeded` (e-book) | o încasare `produs` cu `product_id` = e-book-ul; legată de familie dacă emailul e al unei familii, altfel pe `buyer_email` (fără familie nouă), ca în CRM |
| `customer.subscription.created/updated` | rândul din `stripe_subscriptions` (stare, plătit până la, anulare programată); schimbarea de plan din Stripe mută și planul familiei |
| `customer.subscription.deleted` | abonament încheiat; dacă a fost anulat imediat, accesul (`expires`) se oprește la data anulării |
| `invoice.payment_failed` | rând în activitate; Stripe reîncearcă singur plata, accesul rămâne până la `expires` |
| `charge.refunded` | `payments.refunded_amount` / `refunded_at` (suma încasată inițial rămâne în `amount`) |

Fiecare scriere lasă un rând în jurnalul CRM-ului (`activity`), ex. „Stripe · Încasare 350.00 lei · Abonament STANDARD · …”.
Încasările online au `source = 'stripe'` și metoda „Card site”.

---

## 2. Securitate

- **Prețul nu vine niciodată din browser.** Cererea trimite doar `offer_id`, emailul, numele și opțional un cod de reducere.
  Oferta se citește din baza de date (vizibilă, cu preț Stripe), iar prețul din Stripe e verificat: activ, RON,
  **exact suma din CRM**, lunar la abonamente. Dacă diferă, plata e refuzată până la o nouă sincronizare.
  Sumele înregistrate vin doar din evenimentele / sesiunile Stripe.
- **Codul de reducere se verifică pe server, în baza noastră, înainte de pagina Stripe.** `stripe_coupon_check()` citește
  `public.coupons` și respinge codul care: nu există în CRM (chiar dacă există în Stripe), e dezactivat sau încă nevalabil
  („Codul nu este valid.”), a expirat (ziua calendaristică Europe/Bucharest, inclusiv; „Codul a expirat.”), nu se aplică la
  produsul ales (abonament / e-book, `plans`, `offer_ids`; „Codul nu se aplică la acest produs.”), și-a atins limita totală
  (`greatest(times_used, încasările cu codul)`, ca în CRM) sau limita pe client — încasările cu acel cod ale familiei /
  emailului cumpărătorului (`lower(members.email)`, `payments.buyer_email`, familia logată), plus `discounted_cycles` la
  abonamente („Codul a fost deja folosit.”). Abia apoi pleacă spre Stripe DOAR acel promotion code (`discounts`);
  `allow_promotion_codes` e mereu `false`, cu sau fără cod, deci codurile nu se pot scrie pe pagina Stripe și regula „o dată
  pe client” nu poate fi ocolită acolo. Un cod fără email nu se acceptă (limita pe client nu s-ar putea verifica).
- **Email și nume:** emailul e validat și trecut în litere mici (cel mult 254 de caractere), numele e curățat și tăiat la
  100 de caractere. Emailul devine `customer_email` doar dacă familia logată nu are deja client Stripe (emailul familiei
  logate are prioritate); numele merge în `metadata.buyer_name`. Nu se salvează nimic în CRM direct din cerere: CRM-ul se
  completează doar din evenimentele Stripe.
- **Adresa de anulare:** `cancel_url` duce la `plata.html?produs=<cheie>&plata=anulata`, cu cheia luată dintr-o hartă
  `offers.id → cheie` de pe server (`PRODUCT_KEYS` în `stripe-checkout/handler.ts`), nu din cerere; ofertele care lipsesc
  din hartă se întorc pe `/?plata=anulata` (site-ul; `/site.html` vechi e redirecționat spre `/` cu tot cu parametri). Adresele se construiesc tot doar din originea permisă.
- **Webhook:** corpul brut e verificat cu semnătura Stripe (`constructEventAsync` + `SubtleCryptoProvider`,
  `STRIPE_WEBHOOK_SECRET`); fără semnătură validă sau cu semnătură mai veche de 5 minute → 400, nimic scris.
- **Idempotență:** fiecare eveniment e ținut minte în `stripe_events`; o livrare repetată nu mai scrie nimic.
  În plus, id-urile Stripe din `payments` sunt unice, deci o factură / o sesiune nu poate deveni două încasări,
  chiar dacă vin pe căi diferite (webhook + pagina de succes). Evenimentele vechi sosite după unele noi sunt ignorate.
  La o eroare, mesajul rămâne în `stripe_events.error` și funcția răspunde 500, ca Stripe să reîncerce (până la 3 zile).
- **CORS strict:** funcțiile apelate din browser acceptă doar originile din `ALLOWED_ORIGINS`; adresele de
  întoarcere după plată se construiesc doar din originea permisă. Fără `ALLOWED_ORIGINS`, refuză tot.
- **Baza de date:** tabelele noi au RLS (doar adminii CRM le văd), fără drepturi pentru anon / authenticated;
  funcțiile `stripe_*` pot fi apelate doar cu cheia service_role, din funcții.
- **Portal:** `stripe-portal` și `member_id` din plată se iau doar dintr-un cont de portal valid (creat de CRM,
  email confirmat, același email ca familia). Clientul Stripe vine din baza de date, nu din cerere.
- **E-book-uri:** linkul de descărcare e semnat, valabil 10 minute, doar pentru o plată confirmată direct cu Stripe,
  cel mult 5 descărcări pe cumpărare, timp de 30 de zile; o plată rambursată integral nu mai primește link.
- Erorile arătate oamenilor sunt generice, în română; detaliile merg doar în logurile funcțiilor.

---

## 3. Pașii proprietarului

Toate cheile se pun **doar** în dashboard-urile Stripe și Supabase. Nu le trimite pe chat, email sau în cod.

### 3.1 Contul Stripe (în modul Test)
1. Creează contul pe stripe.com, cu datele firmei / PFA-ului care încasează. Lasă comutatorul **Test mode** pornit.
2. Settings → Business → Public details: numele afișat pe extrasul de card, emailul de suport, adresa site-ului.
3. Settings → Payments → Payment methods: carduri (implicit). Moneda prețurilor e RON (o pun funcțiile).
4. Settings → Customer emails: pornește „Successful payments” (chitanța Stripe) și „Refunds”.

### 3.2 Migrarea bazei de date
După review, în Supabase → SQL Editor rulează, în ordine, `supabase/migrations/20261215100000_stripe.sql`,
`supabase/migrations/20261215110000_stripe_portal.sql` și `supabase/migrations/20261215120000_stripe_coupon_check.sql`
(toate se pot rula de mai multe ori fără efecte în plus). Prima nu depinde de migrarea portalului; a doua se creează
oricum, dar butonul din portal merge doar cu migrarea portalului (20261210150000) aplicată. A treia are nevoie de tabelul
`coupons` (20261210185000); fără ea, plata cu cod de reducere dă eroare (plata fără cod merge).

### 3.3 Secretele funcțiilor (Supabase → Edge Functions → Secrets)
| Nume | Valoare |
|---|---|
| `STRIPE_SECRET_KEY` | Stripe → Developers → API keys → **Secret key** (`sk_test_…` acum, `sk_live_…` la lansare). Se poate folosi și o cheie restricționată `rk_…` cu drept de scriere pe Checkout Sessions, Customers, Customer portal, Products, Prices și citire pe Invoices, Promotion codes. |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` de la pasul 3.5 |
| `ALLOWED_ORIGINS` | adresele de unde se plătește, separate prin virgulă, ex. `https://www.parintisicopiide10.com,https://parintisicopiide10.com,https://romina-crm.vercel.app` (plus `http://localhost:8080` doar pentru teste locale) |

`SUPABASE_URL`, `SUPABASE_ANON_KEY` și `SUPABASE_SERVICE_ROLE_KEY` le pune Supabase automat.

### 3.4 Publicarea funcțiilor
```
supabase functions deploy stripe-webhook         --project-ref ccsuzpxjfplzqlherzjh --no-verify-jwt
supabase functions deploy stripe-checkout        --project-ref ccsuzpxjfplzqlherzjh --no-verify-jwt
supabase functions deploy stripe-checkout-status --project-ref ccsuzpxjfplzqlherzjh --no-verify-jwt
supabase functions deploy stripe-create-account --project-ref ccsuzpxjfplzqlherzjh --no-verify-jwt
supabase functions deploy stripe-portal          --project-ref ccsuzpxjfplzqlherzjh --no-verify-jwt
supabase functions deploy stripe-sync-products   --project-ref ccsuzpxjfplzqlherzjh --no-verify-jwt
```
`--no-verify-jwt` e obligatoriu la `stripe-webhook` (Stripe nu trimite token Supabase; semnătura e verificarea).
Celelalte își verifică singure apelantul (părintele, adminul sau plata la Stripe).

### 3.5 Webhook-ul (Stripe → Developers → Webhooks → Add endpoint)
- Endpoint URL: **`https://ccsuzpxjfplzqlherzjh.supabase.co/functions/v1/stripe-webhook`**
- Evenimente (exact acestea):
  - `checkout.session.completed`
  - `checkout.session.async_payment_succeeded`
  - `invoice.paid`
  - `invoice.payment_failed`
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `charge.refunded`
- După creare: „Signing secret” → **Reveal** → copiezi `whsec_…` în secretul `STRIPE_WEBHOOK_SECRET` (pasul 3.3).

### 3.6 Produsele și prețurile (fără copiat id-uri)
Funcția `stripe-sync-products` creează în Stripe un produs și un preț în RON pentru fiecare ofertă vizibilă din
`offers` (abonamentele lunar, e-book-urile o dată) și salvează `stripe_product_id` / `stripe_price_id`.
Din CRM: **Plăți → Stripe → „Verifică”** (doar arată ce ar face, `dry_run`), apoi **„Sincronizează cu Stripe”**
(cere confirmare). Tabelul „Prețuri în Stripe” arată apoi `stripe_price_id` pentru fiecare ofertă.
Se rulează din nou după orice schimbare de preț în CRM: se creează un preț nou, cel vechi se arhivează (abonații
existenți rămân pe prețul lor până îi muți din Stripe). Prețurile speciale (`members.custom_price`) nu sunt în Stripe.

### 3.7 Codurile de reducere
Un cod funcționează doar dacă există **în două locuri**, cu exact același text:
1. în CRM, **Plăți → Cupoane** (tabelul `coupons`): aici stau regulile pe care le aplică serverul — activ, de la / până la,
   abonamente sau e-book-uri (și care), limita totală de utilizări, limita pe client, câte luni are reducere;
2. în Stripe → Product catalog → Coupons: cuponul (procent / sumă, durata: o dată / mai multe luni / mereu, eventual doar
   pentru anumite produse) și apoi un **Promotion code** activ cu exact același cod. Stripe face reducerea efectivă.
Clientul scrie codul pe `plata.html` („Ai un cod de reducere?”), nu pe pagina Stripe (acolo câmpul e oprit). Codul din Stripe
care nu e în CRM e respins; la fel cel din CRM care nu are promotion code activ în Stripe. Codul folosit ajunge în
`payments.coupon_code`, iar `coupons.times_used` crește. Pe Stripe sunt deja create ACCES10 (100%, mereu, doar Materiale) și
CLUB10 (50%, o dată, doar Materiale), care au și rânduri în `coupons`.
Atenție la codurile de **100%** pe un e-book: Stripe confirmă comanda fără plată (`no_payment_required`), iar CRM-ul o
înregistrează ca vânzare de 0 lei și dă linkul de descărcare. Limitează-le în CRM (`usage_limit`, `limit_per_customer`,
`expires_at`) ca să nu poată fi folosite de oricine și de oricâte ori.
Limitele se verifică la deschiderea plății, iar încasarea se înregistrează abia după plată: două plăți deschise în același
timp cu același cod pot trece amândouă. Pentru coduri foarte valoroase pune și în Stripe „Max redemptions” pe promotion code.

### 3.8 Customer Portal (Settings → Billing → Customer portal)
- pornit: actualizare metodă de plată, istoric facturi, **anulare abonament → la sfârșitul perioadei**;
- schimbarea planului: oprită (sau doar între STANDARD / FAMILY / Materiale, dacă Romina vrea);
- linkuri: politica de confidențialitate (`/confidentialitate.html`) și termenii;
- Business information: numele afișat și emailul de contact.

### 3.9 Fișierele e-book-urilor
Linkul de descărcare folosește fișierul din bucketul `wix-media` legat de e-book prin `media_files.offer_id`.
Azi există în bucket doar 5 PDF-uri (ex. „Provocarea celor 30 zile.pdf”); restul se încarcă în `wix-media` și se leagă:
```sql
update public.media_files set offer_id = '<offers.id al e-book-ului>' where id = '<media_files.id al PDF-ului>';
```
Un e-book fără fișier legat se vinde, dar pagina de succes spune că Romina îl trimite ea.

### 3.10 Test complet (în modul Test)
Card `4242 4242 4242 4242`, orice dată viitoare, orice CVC. Card cu 3D Secure: `4000 0025 0000 3155`.
Card refuzat la reînnoire: `4000 0000 0000 0341`. Verifici: încasarea în CRM, planul și „acces până la”, rândul din
activitate, Stripe → Webhooks → livrările cu 200, iar în Supabase `select * from stripe_events order by received_at desc`
(coloana `error` trebuie să fie goală).

### 3.11 Lansarea (cheile live)
1. Stripe → activează contul (date firmă, cont bancar, verificare identitate).
2. Oprește Test mode; ia cheia live `sk_live_…` și pune-o în `STRIPE_SECRET_KEY`.
3. Creează **din nou** webhook-ul (pasul 3.5) în modul live; noul `whsec_…` intră în `STRIPE_WEBHOOK_SECRET`.
4. Refă în live cupoanele / codurile (3.7) și setările Customer Portal (3.8): modurile Test și Live sunt separate.
5. Rulează din nou `stripe-sync-products`: id-urile de test nu există în live, deci funcția creează automat produsele
   și prețurile live și le salvează.
6. O plată reală mică (un e-book), apoi rambursarea ei din Stripe, ca verificare.

### 3.12 Abonații activi din Wix
Abonamentele plătite azi prin Wix rămân la Wix: datele de card nu se mută automat din Wix în Stripe (nu presupune
că se poate; verifică direct cu Wix și Stripe dacă vrei o migrare de carduri). Varianta simplă, fără plăți duble:
1. Lista abonaților activi e în CRM (`wix_plan_orders` cu status ACTIVE) și fiecare familie are deja `expires`.
2. Pentru fiecare: în Wix, anularea abonamentului **la sfârșitul perioadei plătite**.
3. Familia primește de la Romina linkul de abonare nou (site-ul nou, plata Stripe), de folosit după ce i se termină
   perioada plătită pe Wix. Prima plată Stripe prelungește `expires` de la sfârșitul perioadei curente.
4. Prețurile speciale vechi (ex. 100 sau 200 lei pentru STANDARD) se pot păstra cu un cupon Stripe dedicat familiei.

### 3.13 Facturi fiscale
Chitanțele trimise de Stripe nu sunt facturi fiscale românești. Pentru facturi (inclusiv e-Factura, unde se aplică)
e nevoie de un program de facturare sau de contabil; stabiliți cu contabilul cum se emit pentru plățile din Stripe.

---

### 3.14 Pornirea plății pe site și în portal
Doar după 3.1–3.10 (în Test mode) și, pentru bani reali, 3.11:
1. `index.html` (site-ul): `var PAY = { provider: 'wix' };` → `'stripe'`. Butoanele „Alege …” / „Cumpără acum” devin linkuri spre
   `plata.html?produs=<cheie>` (în aceeași filă; cheile sunt cele din `LINKS` / `OFFER_IDS`). Pe `plata.html` clientul
   scrie emailul, numele și eventual codul, apasă „Plătește” și ajunge pe pagina Stripe (cererea către `stripe-checkout`
   conține doar `offer_id`, `email`, `name` și `coupon`). Cu `'wix'` totul rămâne ca înainte (linkurile Wix din `LINKS`).
   `plata.html` are propriul tabel de produse (nume, preț afișat, imagine din bucketul `produse`, `offers.id`); când se
   schimbă un preț sau o ofertă, se actualizează și acolo (prețul real îl citește oricum serverul din CRM) și în
   `PRODUCT_KEYS` din `stripe-checkout/handler.ts`.
2. `portal.html`: `const PAY={provider:'wix'};` → `'stripe'`. În „Contul meu” apare „Gestionează abonamentul / cardul”
   doar pentru familiile cu client Stripe.
3. Publică site-ul (Vercel; `plata.html` e pagină nouă, `noindex`). Verifică o plată de test cap-coadă: site → `plata.html` → Stripe → `plata-reusita.html` → descărcare, și o plată anulată (înapoi pe `plata.html` cu nota „Plata a fost anulată”).
Revenirea la Wix: aceleași două rânduri, înapoi pe `'wix'`.

### Ce vede adminul în CRM (doar citire)
- **Plăți → Încasări**: eticheta „Stripe” la plățile online și „Rambursat” / „Rambursat parțial”.
- **Plăți → Stripe**: abonamentele Stripe (stare, plătit până la, anulare la final de perioadă, client Stripe),
  prețurile Stripe pe ofertă, butoanele „Verifică” / „Sincronizează cu Stripe”. Fără migrare: un mesaj, restul merge.
- **Fișa familiei**: secțiunea „Plăți online (Stripe)”. **Setări → Integrări**: starea Stripe.

## 4. Teste

`tests/qa/stripe.test.js` (în scratchpad-ul sesiunii, ca celelalte suite QA): 67 de teste, rulate cu Node pe un
PostgreSQL local cu toate migrările (funcțiile SQL rulează de-adevăratelea, ca service_role) și cu biblioteca Stripe
reală pentru semnăturile webhook-urilor: semnătură lipsă / greșită / modificată / veche, livrări repetate, preț trimis
din browser ignorat, CORS, ciclul complet al unui abonament (creare familie, inclusiv cu evenimente simultane, plată, reînnoire, plată eșuată,
anulare programată, încheiere, anulare imediată, schimbare de plan), rambursări, e-book-uri, descărcări (doar plăți
confirmate, limită, rambursate, expirate), sincronizarea produselor, drepturile din baza de date. Regula codurilor de
reducere (`stripe_coupon_check` pe PostgreSQL + `stripe-checkout`): cod inexistent / dezactivat / nevalabil încă / expirat
(limita zilei București), alt produs (scope, plans, offer_ids), limita totală (`greatest`), limita pe client (după email,
familie, `buyer_email`), mesajele în română, codul din Stripe dar nu din CRM, `allow_promotion_codes` false, email și nume
(validare, tăiere, prioritatea clientului Stripe), `cancel_url`. Funcțiile au trecut și de `deno check` / `deno lint`.

`tests/qa/stripe-ui.test.js` (31 de teste): interfața (Playwright, fără rețea reală): cu `PAY` pe `'wix'` site-ul și portalul nu se
schimbă; cu `'stripe'` butoanele duc pe `plata.html?produs=<cheie>`; `plata.html` (toate cele 11 produse, produs necunoscut,
validare, cererea cu doar `offer_id` / `email` / `name` / `coupon`, fără dublă trimitere, timeout de 20 s, erori cu telefonul,
redirect doar spre `checkout.stripe.com`, `?demo`, anulare, 390 / 1440 px, luminos / întunecat, contrast AA, fără scroll
orizontal); `plata-reusita.html` (plătit, neconfirmat, rambursat, limită, link străin refuzat); portalul cu
`billing.stripe.com`; CRM în demo, cu date Stripe și fără migrare; `portal_stripe()` pe PostgreSQL.

## 5. Ce urmează (nu e făcut)
- Pornirea plății pe site și în portal (pasul 3.14), după testul complet în Test mode.
- Portalul (`my_owns_offer`, migrarea 20261210150000, neaplicată) încă dă acces la un e-book și după o rambursare
  integrală; se poate adăuga condiția `refunded_amount < amount` după ce ambele migrări sunt aplicate.
- Familiile create automat la prima plată au doar părintele și emailul: copiii se completează în CRM.
- Emailul scris pe `plata.html` / pagina Stripe nu e verificat. O plată anonimă (de pe site) se leagă de familia cu același email
  (ca la importul din Wix); dacă familia nu avea încă client Stripe, îl primește pe cel al plătitorului. Verifică în
  Jurnal rândurile „Stripe · …” la plăți de la familii existente, mai ales dacă un părinte spune că „Gestionează
  abonamentul” îi arată alt card.
- Rambursarea unei luni de abonament nu scurtează accesul (`expires`); dacă e cazul, se modifică manual în fișă.
