// Edge function „stripe-checkout” (Supabase, Deno): POST {offer_id, email?, name?, coupon?} → {url} spre pagina de plată Stripe (plata.html anonim sau portal.html cu tokenul părintelui).
// Toată logica e în handler.ts (comentată acolo); aici e doar legătura cu Deno și cu biblioteca Stripe.
//
// Deploy (îl face proprietarul proiectului, după review; vezi docs/stripe.md):
//   supabase functions deploy stripe-checkout --project-ref <ref> --no-verify-jwt (site-ul poate trimite o cheie publishable, care nu e JWT)
// Secrete (Supabase → Edge Functions → Secrets, niciodată în cod sau în chat): STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
// ALLOWED_ORIGINS. SUPABASE_URL, SUPABASE_ANON_KEY și SUPABASE_SERVICE_ROLE_KEY le pune Supabase automat.
import Stripe from 'npm:stripe@23.2.0';
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { STRIPE_API_VERSION } from '../_shared/stripe-common.ts';
import { makeHandler } from './handler.ts';

Deno.serve(makeHandler({
  env: (name) => Deno.env.get(name),
  createClient,
  makeStripe: (key) => new Stripe(key, { apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 2 }),
  cryptoProvider: Stripe.createSubtleCryptoProvider(),
}));
