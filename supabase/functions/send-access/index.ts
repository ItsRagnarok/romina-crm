// Edge function „send-access” (Supabase, Deno): adminul CRM trimite familiilor pe email accesul în portal
// (link personal cu care părintele își alege parola). Toată logica e în handler.ts, textul emailului în email.ts,
// clientul SMTP (fără biblioteci, comun) în ../_shared/smtp.ts.
//
// Deploy (îl face proprietarul proiectului, după review):
//   supabase functions deploy send-access --project-ref <ref>
// verify_jwt rămâne pornit (implicit): doar un utilizator logat ajunge la funcție, iar funcția verifică în plus
// tokenul + is_crm_admin. Dacă gateway-ul respinge tokenul înainte de funcție („Invalid JWT”, la cheile JWT noi),
// se publică cu --no-verify-jwt, ca celelalte funcții: verificarea adminului rămâne în funcție.
// Secrete (Supabase → Edge Functions → Secrets; niciodată în cod sau în chat):
//   SMTP_HOST (glc58.hostico.ro), SMTP_PORT (implicit 465, TLS), SMTP_USER (noreply@parintisicopiide10.com),
//   SMTP_PASS (parola căsuței noreply@), opțional MAIL_FROM, MAIL_REPLY_TO, PORTAL_URL. ALLOWED_ORIGINS există deja.
//   Fără SMTP_HOST / SMTP_USER / SMTP_PASS funcția doar simulează (arată ce s-ar trimite).
// SUPABASE_URL, SUPABASE_ANON_KEY și SUPABASE_SERVICE_ROLE_KEY le pune Supabase automat.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { makeHandler } from './handler.ts';
import { SmtpClient } from '../_shared/smtp.ts';

const rand = () => crypto.randomUUID().replace(/-/g, '');

Deno.serve(makeHandler({
  env: (name) => Deno.env.get(name),
  createClient,
  makeMailer: (cfg) => {
    const client = new SmtpClient({ ...cfg, heloName: 'parintisicopiide10.com' }, (host, port) => Deno.connectTls({ hostname: host, port }));
    return {
      send: (m) => client.send(m, { date: new Date(), messageId: `${rand()}@parintisicopiide10.com`, boundary: `=_${rand()}` }),
      close: () => client.close(),
    };
  },
}));
