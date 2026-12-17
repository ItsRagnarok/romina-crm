// Edge function „blog-images” (Supabase, Deno): doar adminii CRM; copiază pozele blogului de pe Wix în bucketul
// public „blog” și rescrie adresele în blog_posts. Toată logica e în handler.ts (comentată acolo).
//
// Deploy (îl face proprietarul proiectului, după review și DUPĂ migrarea 20261217120000_public_blog.sql):
//   supabase functions deploy blog-images --project-ref <ref>
// Funcția își verifică singură apelantul (tokenul adminului + is_crm_admin). Dacă gateway-ul respinge tokenul
// înainte de funcție („Invalid JWT”, la cheile JWT noi), se deployează cu --no-verify-jwt.
// Secrete: niciunul nou. ALLOWED_ORIGINS (de la Stripe) trebuie să conțină adresa CRM-ului din care se apelează.
// SUPABASE_URL, SUPABASE_ANON_KEY și SUPABASE_SERVICE_ROLE_KEY le pune Supabase automat.
// Rulare (din CRM, logat ca admin, în consola browserului):
//   await sb.functions.invoke('blog-images', { body: { dry_run: true } })            // probă, nu schimbă nimic
//   await sb.functions.invoke('blog-images', { body: { dry_run: false, limit: 10 } }) // de repetat până remaining = 0
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { makeHandler } from './handler.ts';

Deno.serve(makeHandler({ env: (name) => Deno.env.get(name), createClient }));
