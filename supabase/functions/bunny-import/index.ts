// Edge function „bunny-import” (Supabase, Deno): doar adminii CRM; trimite videourile din Wix în Bunny Stream și
// ține evidența în media_files. Toată logica e în handler.ts (comentată acolo); API-ul Bunny e în _shared/bunny.ts.
//
// Deploy (îl face proprietarul proiectului, după review; vezi docs/bunny.md):
//   supabase functions deploy bunny-import --project-ref <ref>
// Funcția își verifică singură apelantul (tokenul adminului + is_crm_admin). Dacă gateway-ul respinge tokenul
// înainte de funcție („Invalid JWT”, la cheile JWT noi), se deployează cu --no-verify-jwt.
// Secrete (Supabase → Edge Functions → Secrets): BUNNY_API_KEY = cheia API a CONTULUI Bunny (singura pusă de proprietar);
// ALLOWED_ORIGINS există de la Stripe. Biblioteca și cheile ei le creează / salvează acțiunea „setup” (public.bunny_config).
// Opțional: BUNNY_LIBRARY_ID + BUNNY_LIBRARY_API_KEY au prioritate față de tabel.
// SUPABASE_URL, SUPABASE_ANON_KEY și SUPABASE_SERVICE_ROLE_KEY le pune Supabase automat.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { makeHandler } from './handler.ts';

Deno.serve(makeHandler({ env: (name) => Deno.env.get(name), createClient }));
