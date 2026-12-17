// Edge function „stripe-create-account” (Supabase, Deno): pe pagina de după plată, clienta își alege parola și primește
// contul de portal. Toată logica e în handler.ts (comentată acolo).
// Deploy: --no-verify-jwt (clienta nu e logată; session_id e verificat cu Stripe).
// Secrete: STRIPE_SECRET_KEY, ALLOWED_ORIGINS (Supabase → Edge Functions → Secrets). Restul le pune Supabase.
import Stripe from 'npm:stripe@23.2.0';
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { STRIPE_API_VERSION } from '../_shared/stripe-common.ts';
import { makeHandler } from './handler.ts';

Deno.serve(makeHandler({
  env: (name) => Deno.env.get(name),
  createClient,
  makeStripe: (key) => new Stripe(key, { apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 2 }),
}));
