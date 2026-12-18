# CRM · Părinți și copii de 10

CRM pentru comunitatea „Părinți și copii de 10” (Romina Smeu): membri și abonamente,
rezervări la sesiunea gratuită, calendar cu linkuri Zoom, programe, mastermind pentru părinți,
plan de conținut, campanii de donații și încasări.

Totul e un singur fișier static, `admin.html`, fără build (servit la `/admin`; la `/` e site-ul public, `index.html`;
portalul părinților e `portal.html`; vezi `vercel.json` și `docs/mutare-domeniu.md`).

## Două moduri

- **Demo**: `SUPABASE_URL` și `SUPABASE_KEY` sunt goale în `admin.html`. Datele stau doar în
  browserul respectiv (`localStorage`) și pornește cu date de exemplu.
- **Bază de date**: cele două valori sunt completate. Aplicația cere login și citește și scrie
  datele în Supabase, deci le vezi la fel de pe orice dispozitiv.

## Conectarea la Supabase (o singură dată)

1. Pe [supabase.com](https://supabase.com) creezi un proiect nou (ex. `romina-crm`, regiunea
   Frankfurt / eu-central-1).
2. **Tabelele.** *SQL Editor* → *New query* → lipești tot conținutul din
   `supabase/migrations/20261130120000_init.sql` → *Run*. Apoi, la fel și în ordine, celelalte fișiere din `supabase/migrations/` (ultimul, `20261210090000_plans_children_products.sql`, aduce abonamentele STANDARD/FAMILY, mai mulți copii pe familie și vânzările de ebook-uri).
3. **Contul Rominei.**
   - *Authentication* → *Users* → *Add user* → *Create new user*: emailul și parola ei
     (bifează *Auto Confirm User*).
   - În *SQL Editor* rulezi:
     ```sql
     insert into public.crm_admins (email) values ('emailul.rominei@exemplu.ro');
     ```
     Emailul trebuie scris cu litere mici.
4. **Închizi înregistrările publice (obligatoriu, înainte de a pune emailul Rominei în `crm_admins`).**
   *Authentication* → *Sign In / Providers* → dezactivezi *Allow new users to sign up* și
   *Allow anonymous sign-ins*. Conturile le creează doar adminul (din dashboard sau prin funcția
   `parent-access`). Motiv: baza de date consideră admin orice cont cu email confirmat din
   `crm_admins`; dacă înscrierea publică e pornită și emailul adminului nu are încă cont, oricine
   și-ar putea crea cont cu acel email. Conturile de părinte nu sunt afectate: portalul cere
   marcajul `app_metadata.portal = 'parinte'`, pe care îl scrie doar `service_role`.
5. **Conectezi aplicația.** Iei *Project URL* și *Publishable key* (butonul *Connect* sau
   *Project Settings → API Keys*) și le pui la începutul scriptului din `admin.html`:
   ```js
   const SUPABASE_URL='https://xxxx.supabase.co';
   const SUPABASE_KEY='sb_publishable_...';
   ```
   Cheia publishable poate sta în cod: datele sunt protejate de login și de Row Level
   Security, iar fără un cont din `crm_admins` nu se poate citi nimic.
6. **Opțional: mutarea datelor din modul demo.** În versiunea veche: *Salvează backup*. În
   versiunea conectată, după login: *Încarcă backup*.

Pentru linkul *Am uitat parola*: *Authentication* → *URL Configuration* → pune adresa
site-ului la *Site URL*.

## Formulare de pe site

Politicile din baza de date permit oricui doar **să adauge** (nu și să citească):

- rezervări în `bookings`, cu `status = 'nou'`;
- înscrieri la mastermind în `mastermind_interest`.

Un formular de pe site le poate trimite direct, cu aceeași cheie publishable.
