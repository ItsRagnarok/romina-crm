# Videourile lecțiilor pe Bunny Stream

Cele 76 de videouri (~30 GB, majoritatea înregistrări Zoom) sunt azi doar pe Wix (`video.wixstatic.com`), iar
lecțiile video din portal le redau cu adresa directă din Wix. Bunny Stream le ține protejate: se văd doar din portal,
doar de familiile cu acces la program, cu un link care expiră și fără fișier de descărcat.

> Stadiu: codul și migrarea sunt scrise și testate local. **Nimic nu e aplicat sau publicat încă**: migrarea nu e
> rulată pe Romina DB, funcțiile nu sunt publicate, iar în `portal.html` comutatorul `VIDEO` e pe `'wix'`, deci
> portalul se comportă exact ca înainte.
>
> **Singurul pas al proprietarului** (pasul 4 din `docs/predare.md`): Supabase → Edge Functions → Secrets →
> `BUNNY_API_KEY` = cheia API a **contului** Bunny. Biblioteca video, setările ei de siguranță și cheile ei le face
> CRM-ul, cu butonul **Configurează Bunny**.

---

## 1. Cum funcționează

```
CRM (admin) „Configurează Bunny” ──▶ bunny-import (setup), cu BUNNY_API_KEY (cheia CONTULUI, api.bunny.net)
                                          │ găsește sau creează biblioteca „Romina - Lectii” și îi pune setările de siguranță
                                          ▼
                 public.bunny_config (un rând, doar service_role): id bibliotecă, cheia API a bibliotecii, cheia de semnare

CRM (admin) „Importă videourile în Bunny” ──▶ bunny-import ──▶ Bunny: „ia fișierul de la adresa asta din Wix”
                                                   │                  (Bunny îl descarcă singur, nimic nu trece prin funcție)
                                                   ▼
                                     media_files.bunny_video_id / bunny_status   (queued → processing → ready)

portal.html, lecție video ──▶ video-token (tokenul părintelui) ──▶ Romina DB: portal_lesson_video (are acces la program?)
                                     │ da: GUID-ul videoului (+ cheia de semnare din bunny_config, citită de funcție)
                                     ▼
                     link semnat, 2 ore ──▶ <iframe> iframe.mediadelivery.net/embed/<bibliotecă>/<video>?token=…&expires=…

admin.html (CRM), Materiale → un video ──▶ video-token {media_id} (tokenul adminului) ──▶ is_crm_admin + media_files
                                     ▼ (doar bunny_status = ready; altfel „Se procesează în Bunny”)
                     același link semnat, 2 ore ──▶ <iframe> în sertarul materialului
```

| Fișier | Rol |
|---|---|
| `supabase/migrations/20261217100000_bunny_video.sql` | tabelul `bunny_config`, coloanele `bunny_*`, legătura lecție → video, `portal_lesson_video()` (părintele), `bunny_config_*()` și `bunny_import_*()` (doar service_role) |
| `supabase/functions/video-token/` | linkul semnat de 2 ore: `{lesson_id}` pentru videoul unei lecții (doar părintele cu acces), `{media_id}` pentru un video din Materiale (doar adminii CRM, `is_crm_admin`). Un video care nu e încă `ready` în `media_files` → 409 `processing` (portalul rămâne pe Wix) |
| `supabase/functions/bunny-import/` | doar admin: `setup` (biblioteca), `import` (videourile din Wix, în pași), `refresh` / `status` |
| `supabase/functions/_shared/bunny-account.ts` | API-ul de CONT (api.bunny.net): găsește / creează / configurează biblioteca; toate numele de câmpuri într-un loc |
| `supabase/functions/_shared/bunny.ts` | API-ul BIBLIOTECII (video.bunnycdn.com), linkul semnat, stările, citirea configurării |
| `portal.html` | comutatorul `VIDEO` și playerul (iframe) în pagina lecției |
| `admin.html` | Setări → Integrări → cardul **Bunny Stream** (Configurează, Verifică starea, Importă) |

### Configurarea (butonul „Configurează Bunny”)

`bunny-import` cu `{"action": "setup"}` (idempotent, se poate apăsa de câte ori e nevoie):

1. caută biblioteca **Romina - Lectii** (`GET api.bunny.net/videolibrary`); dacă nu există, o creează
   (`POST …/videolibrary` cu `{"Name": "Romina - Lectii", "ReplicationRegions": []}`, regiunea implicită de stocare);
2. îi pune setările (`POST …/videolibrary/{id}`): token pentru iframe (`PlayerTokenAuthenticationEnabled`) și pe CDN
   (`EnableTokenAuthentication`), fără MP4 (`EnableMP4Fallback: false`), fără redare directă (`AllowDirectPlay: false`),
   cereri fără referrer blocate (`BlockNoneReferrer: true`);
3. adaugă referrerii care lipsesc, `romina-crm.vercel.app` și `parintisicopiide10.com` (`POST …/addAllowedReferrer`);
4. citește biblioteca înapoi și salvează în `public.bunny_config` id-ul, cheia API a bibliotecii (`ApiKey`) și cheia
   de semnare (căutată în `SecurityKey` / `TokenAuthenticationKey` / `TokenSecurityKey` / `ZoneSecurityKey`, apoi
   `ZoneSecurityKey` pe pull zone-ul bibliotecii). Dacă o cheie nu se găsește, cardul spune clar care lipsește;
   importul și playerul nu pornesc până atunci.

Răspunsul spre CRM nu conține nicio cheie. Opțional, secretele `BUNNY_LIBRARY_ID`, `BUNNY_LIBRARY_API_KEY` și
`BUNNY_TOKEN_KEY` au prioritate față de tabel (de exemplu dacă un nume de câmp din Bunny e altul decât cel așteptat).

### Legătura lecție → video

Importul din Wix a pus în `program_lessons.video_wix_id` id-ul fișierului din Wix, același cu `media_files.id`
(verificat pe exportul Wix: toate cele 71 de lecții video au fișierul în `media_files`; 5 videouri nu sunt folosite
în nicio lecție). Videoul Bunny se ține **pe fișier** (`media_files.bunny_video_id`), deci un video folosit în două
lecții se importă o singură dată. Ordinea în care se caută videoul unei lecții:

1. `program_lessons.bunny_video_id` (opțional: un video pus direct în Bunny pentru o lecție nouă);
2. fișierul cu `media_files.id = video_wix_id`;
3. fișierul cu id-ul citit din `video_url` (`video.wixstatic.com/video/<id>/…`).

Un fișier cu importul eșuat (`bunny_status = 'error'`) nu se redă; lecția rămâne pe varianta de acum.

### Ce se trimite la Bunny

`media_files.wix_url` = fișierul **original** încărcat în Wix (`…/video/<id>/file`, la rezoluția originală, ex.
1920×1334). `mp4_720_url` e varianta 720p făcută de Wix. Importul trimite originalul; dacă Bunny nu îl poate lua,
„Reîncearcă erorile” trimite varianta 720p. Titlul din Bunny = numele fișierului + `[wix:<id>]`, ca importul să
recunoască un video deja trimis.

## 2. Siguranță

- **Dreptul îl decide baza de date, cu tokenul părintelui.** `video-token` cheamă `portal_lesson_video` cu tokenul
  părintelui: familia vine din `auth.uid()` prin `my_member_id()`, iar accesul din `my_program_access()` — aceleași
  reguli ca la `portal_lesson`. Cererea conține doar id-ul lecției; nimeni nu poate cere un video „în numele” altei
  familii. Cheia service_role e folosită doar după ce accesul e confirmat: starea videoului (`media_files.bunny_status`)
  și configurarea Bunny.
- **CRM-ul (media_id)**: doar adminii (`is_crm_admin` cu tokenul lor); fișierul se citește tot cu tokenul adminului.
- **Link semnat, 2 ore.** `token = SHA256(cheia de semnare + GUID + expires)`. Două ore ajung pentru o lecție; un
  link trimis altcuiva nu mai merge după aceea, iar fără token valid Bunny nu redă nimic. Referrerii permiși și
  blocarea cererilor fără referrer limitează redarea la site-ul portalului.
- **Fără descărcare.** MP4 fallback și redarea directă oprite: Bunny dă doar stream (HLS), nu un fișier .mp4.
- **Cheile Bunny nu ajung în browser.** Contul: doar secretul `BUNNY_API_KEY`. Biblioteca: doar `bunny_config`, care
  are RLS pornit și niciun drept pentru `anon` / `authenticated` (o citesc și o scriu doar funcțiile, ca service_role).
- **Configurarea și importul doar de admin.** `bunny-import` verifică adminul cu tokenul lui (`is_crm_admin`, ca
  `parent-access`) și scrie doar prin funcțiile `bunny_config_*` / `bunny_import_*`, pe care le rulează numai service_role.
- **Drepturi minime în bază.** Toate funcțiile noi au `revoke all … from public, anon, authenticated`; doar
  `portal_lesson_video` primește `authenticated` (un GUID singur nu redă nimic). Părintele tot nu citește `media_files`.
- Ambele funcții acceptă doar originile din `ALLOWED_ORIGINS` (același secret ca la Stripe) și dau erori generice.

## 3. Ordinea de pornire

Pașii 1–5 nu schimbă nimic din ce văd părinții (comutatorul `VIDEO` rămâne `'wix'`).

1. **Cheia Bunny** (proprietarul, singurul lui pas): pasul 4 din `docs/predare.md`. `ALLOWED_ORIGINS` există deja de
   la Stripe și trebuie să conțină adresa CRM-ului și a portalului (ex. `https://romina-crm.vercel.app`, apoi și
   `https://www.parintisicopiide10.com` și `https://parintisicopiide10.com`).
2. **Migrarea** `20261217100000_bunny_video.sql` pe Romina DB (SQL Editor sau `supabase db push`). Se poate rula de
   mai multe ori. Verificare (doar citire):
   `select count(*) filter (where bunny_status is null) as de_trimis from public.media_files where media_type = 'VIDEO';` → 76.
3. **Funcțiile**:
   `supabase functions deploy video-token --project-ref <ref>` și `supabase functions deploy bunny-import --project-ref <ref>`.
   Dacă la apel apare „Invalid JWT” (cheile JWT noi), se publică din nou cu `--no-verify-jwt`: ambele funcții își
   verifică singure tokenul.
4. **Configurarea**: CRM → Setări → Integrări → Bunny Stream → **Configurează Bunny**. Cardul arată biblioteca
   („Romina - Lectii”, numărul ei) și „pregătită”; dacă spune că lipsește o cheie, vezi secțiunea 4. De verificat o
   dată și în panoul Bunny (Stream → biblioteca → Security): token authentication pornit, MP4 oprit, cei doi referreri.
5. **Importul**: întâi un test cu un singur video (bunny-import `{"limit": 1}`), apoi **Importă videourile în Bunny**.
   CRM-ul trimite câte 5 videouri pe apel, până la final; se poate închide pagina și relua oricând (nimic nu se
   trimite de două ori). Bunny descarcă și procesează singur ~30 GB: poate dura câteva ore. **Verifică starea** mai
   târziu, până când toate sunt „gata”. La erori: **Reîncearcă erorile**.
6. **Testul în portal** cu un cont de test: `const VIDEO={provider:'bunny'};` doar local / pe un preview, o lecție
   video (pornește playerul Bunny), aceeași lecție cu un cont fără acces (nu primește link), iar linkul iframe-ului
   deschis din alt browser după 2 ore (refuzat).
7. **Comutatorul**: `const VIDEO={provider:'bunny'};` în `portal.html` (făcut pe 2026-12-17), commit, publicare. O lecție
   fără video în Bunny, cu videoul încă în procesare (`bunny_status` ≠ `ready`) sau o eroare a funcției rămâne automat
   pe varianta Wix. Starea din baza de date se actualizează doar la **Verifică starea** (CRM → Setări → Integrări).
8. Abia după ce totul merge câteva zile: videourile pot fi scoase de pe Wix (și atunci `video_url` din lecții nu mai
   e folosit ca rezervă).

Înapoi: `const VIDEO={provider:'wix'};` și portalul redă din nou din Wix. Videourile din Bunny rămân.

## 4. De verificat când există contul Bunny

API-ul Bunny nu a putut fi citit de aici. Contul: `_shared/bunny-account.ts`; biblioteca: `_shared/bunny.ts`.

Contul (setup):
- forma listei `GET /videolibrary` (array sau `{Items: […]}`) și paginarea `?page=1&perPage=1000`;
- corpul de creare `{Name, ReplicationRegions: []}` și regiunea de stocare implicită (dorit: Europa / Frankfurt);
- numele setărilor: `PlayerTokenAuthenticationEnabled`, `EnableTokenAuthentication`, `EnableMP4Fallback`,
  `AllowDirectPlay`, `BlockNoneReferrer` (setup le citește înapoi din Bunny și le salvează în `bunny_config.settings`);
- **unde e cheia de semnare** (Token Authentication Key): codul încearcă `SecurityKey`, `TokenAuthenticationKey`,
  `TokenSecurityKey`, `ZoneSecurityKey` pe bibliotecă, apoi `ZoneSecurityKey` pe pull zone-ul ei. Dacă nu e niciuna,
  cardul spune „lipsește cheia de semnare”: se adaugă numele corect în `TOKEN_KEY_FIELDS` sau, provizoriu, se pune
  secretul `BUNNY_TOKEN_KEY`;
- că `EnableTokenAuthentication` (token pe CDN) nu împiedică playerul iframe să redea (dacă da, se lasă doar
  `PlayerTokenAuthenticationEnabled`);
- `addAllowedReferrer` cu `{Hostname}` și forma câmpului `AllowedReferrers` (listă sau text cu virgule).

Biblioteca (import și redare):
- **Răspunsul la „fetch”** (`POST /library/{id}/videos/fetch`): dacă întoarce GUID-ul (`id` / `guid` / `videoId`).
  Dacă nu, funcția îl caută după titlu; de verificat că parametrul `search` găsește titlul cu `[wix:<id>]`.
- **Titlul în corpul cererii** de fetch (`{url, title}`): unele versiuni îl primesc ca parametru în adresă.
- **Stările numerice** (0–8) din `mapStatus`.
- **Adresa originală din Wix** (`…/video/<id>/file`): că e publică și Bunny o poate descărca (fișiere mari, ~840 MB);
  altfel „Reîncearcă erorile” folosește varianta 720p.
- **Formatul tokenului de embed** (`SHA256(cheie + GUID + expires)`, hex) și numele parametrilor `token` / `expires`.
- Că referrerii permiși acceptă referer-ul trimis de portal (`strict-origin-when-cross-origin` → originea portalului).

## 5. Teste

Locale, fără Supabase și fără Bunny (în scratchpad-ul sesiunii, `tests/qa/`):
`bunny.test.js` (tokenul verificat cu un SHA256 calculat independent, accesul refuzat fără program / cu token rău /
de pe altă origine, setup idempotent cu un cont Bunny fals, importul idempotent și reluabil, migrarea pe
PostgreSQL 16 local cu drepturile ei, inclusiv `bunny_config` închis pentru anon / authenticated) și
`bunny-ui.test.js` (playerul din portal cu ambele valori ale comutatorului, cardul din CRM).
