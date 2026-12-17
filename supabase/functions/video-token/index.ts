// Edge function „video-token” (Supabase, Deno): linkul semnat (2 ore) pentru videoul unei lecții, pentru părintele
// logat în portal cu acces la program. Toată logica e în handler.ts (comentată acolo).
//
// Deploy (îl face proprietarul proiectului, după review; vezi docs/bunny.md):
//   supabase functions deploy video-token --project-ref <ref>
// Funcția își verifică singură apelantul (tokenul părintelui + portal_lesson_video în baza de date). Dacă gateway-ul
// respinge tokenul înainte de funcție („Invalid JWT”, la cheile JWT noi), se deployează cu --no-verify-jwt.
// Configurarea Bunny (biblioteca, cheia de semnare) vine din public.bunny_config, scrisă de bunny-import → setup.
// Secrete: ALLOWED_ORIGINS (există de la Stripe); opțional BUNNY_LIBRARY_ID + BUNNY_TOKEN_KEY (au prioritate față de tabel).
// SUPABASE_URL, SUPABASE_ANON_KEY și SUPABASE_SERVICE_ROLE_KEY le pune Supabase automat.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { makeHandler } from './handler.ts';

Deno.serve(makeHandler({ env: (name) => Deno.env.get(name), createClient }));
