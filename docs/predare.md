# Predare — ce e gata și ce mai rămâne

## Gata
- **CRM (panou admin):** familii, sesiuni, plăți, cupoane, mesaje, comentarii, contacte, materiale, setări.
- **Date importate din Wix:** familii, plăți (170 / 22.963 lei), cupoane, progres la lecții, ebook-uri, materiale, comentarii, contacte, formulare.
- **Portal părinți (`portal.html`):** lecții, materiale, ebook-uri, plăți, profil. Conturile se fac:
  - automat, pe pagina de după plată (clienta își alege parola), sau
  - din CRM, fișa familiei → „Acces portal” (parolă temporară dată de admin).
- **Supabase:** înscrierea liberă e oprită; migrarea portalului e aplicată; adresa de întoarcere e `https://romina-crm.vercel.app/portal.html`.
- **Stripe:** cele 11 produse cu poze, cupoanele ACCES10 și CLUB10, prețurile legate de produsele din baza de date.
- **Pagini legale:** confidențialitate și accesibilitate (ciorne: 16 puncte marcate „DE VERIFICAT”).

## De făcut de proprietar (în conturile lui, fără chei în chat)
1. **Supabase → Edge Functions → Secrets:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `ALLOWED_ORIGINS=https://romina-crm.vercel.app` (+ domeniul nou după mutare).
2. **Stripe → Webhooks:** endpoint `https://ccsuzpxjfplzqlherzjh.supabase.co/functions/v1/stripe-webhook` (evenimentele din `docs/stripe.md`).
3. **Stripe → Customer Portal:** pornit. **Stripe → Business details:** adresa site-ului nou în loc de Wix.
4. **Email pentru „Am uitat parola”:** un cont la un serviciu de email (ex. Resend), apoi Supabase → Authentication → SMTP. Fără el, parola uitată o resetează adminul din CRM.
5. **Contul Rominei de admin:** emailul ei se adaugă în `crm_admins` și i se face cont (îl facem noi când ni-l dai).
6. **Videourile (30 GB):** cont Bunny Stream; cheia în Supabase Secrets. Mutarea și playerul le facem noi.

## De făcut de noi, după pașii de mai sus
1. Publicarea funcțiilor: `stripe-webhook`, `stripe-checkout-status`, `stripe-portal`, `stripe-sync-products`, `stripe-create-account` (`stripe-checkout` e deja publicată).
2. Plata de test de 1 leu, apoi butoanele site-ului trec de pe Wix pe Stripe (`PAY.provider = 'stripe'` în `site.html` și `portal.html`).
3. Cei 3 abonați activi pe Wix se reabonează prin pagina nouă de plată; abia apoi se anulează abonamentele Wix.
4. Mutarea pe domeniu: `docs/mutare-domeniu.md`.
5. De șters după test: familia „Părinte Demo” (`demo-familie-test`) și contul `demo.parinte@romina-crm.test`; funcția ajutătoare `copy-product-images`.

## Rămâne doar pe Wix
- Facturile vechi și conversațiile din Inbox: se descarcă manual din panoul Wix înainte de închidere.
