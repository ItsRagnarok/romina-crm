// Edge function „mail-inbox” (Supabase, Deno): căsuța contact@parintisicopiide10.com în CRM (Mesaje → „Căsuța contact@”):
// adminul citește emailurile părinților și răspunde din panou. Logica e în handler.ts; clientul IMAP în ../_shared/imap.ts,
// citirea / scrierea MIME în ../_shared/mime.ts, clientul SMTP (comun cu send-access) în ../_shared/smtp.ts.
//
// Deploy (îl face proprietarul proiectului, după review):
//   supabase functions deploy mail-inbox --project-ref <ref>
// verify_jwt rămâne pornit (implicit): doar un utilizator logat ajunge la funcție, iar funcția verifică în plus tokenul +
// is_crm_admin. Dacă gateway-ul respinge tokenul înainte de funcție („Invalid JWT”, la cheile JWT noi), se publică cu
// --no-verify-jwt, ca celelalte funcții: verificarea adminului rămâne în funcție.
// Secrete (Supabase → Edge Functions → Secrets; niciodată în cod sau în chat):
//   IMAP_HOST (glc58.hostico.ro), IMAP_PORT (993, TLS), SMTP_HOST, SMTP_PORT (465, TLS) — comune cu send-access,
//   CONTACT_USER (contact@parintisicopiide10.com), CONTACT_PASS (parola căsuței contact@), opțional CONTACT_FROM_NAME.
//   Fără CONTACT_PASS funcția nu se conectează nicăieri: CRM-ul arată „căsuța nu e conectată încă”.
//   ALLOWED_ORIGINS există deja. SUPABASE_URL și SUPABASE_ANON_KEY le pune Supabase automat.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { makeHandler } from './handler.ts';

// TLS implicit pe ambele porturi (993 / 465): Supabase Edge blochează porturile 25 și 587
const tls = (host: string, port: number) => Deno.connectTls({ hostname: host, port });

Deno.serve(makeHandler({ env: (name) => Deno.env.get(name), createClient, connectImap: tls, connectSmtp: tls }));
