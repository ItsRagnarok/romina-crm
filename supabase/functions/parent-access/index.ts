// Edge function „parent-access” (Supabase, Deno): adminul CRM creează contul de portal al unei familii
// sau îi resetează parola. Toată logica e în handler.ts (comentată acolo).
//
// Deploy (îl face proprietarul proiectului, după review):
//   supabase functions deploy parent-access --project-ref <ref>
// Funcția își verifică singură apelantul (tokenul adminului + is_crm_admin). Dacă proiectul folosește noile
// chei JWT asimetrice și gateway-ul respinge tokenul înainte de funcție („Invalid JWT”), se deployează cu --no-verify-jwt.
// Variabile: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY sunt puse automat de Supabase.
// Opțional: PORTAL_ALLOWED_ORIGINS = adresele de pe care e permis apelul, separate prin virgulă.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { makeHandler } from './handler.ts';

Deno.serve(makeHandler({ env: (name) => Deno.env.get(name), createClient }));
