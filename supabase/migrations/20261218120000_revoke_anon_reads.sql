-- Vizitatorii nelogați (anon) nu citesc, nu modifică și nu șterg nimic direct din tabele.
-- RLS bloca deja aceste operații; aici scoatem și drepturile, ca a doua barieră.
-- Rămân doar INSERT-urile formularelor de pe site (bookings, mastermind_interest), limitate de RLS.
revoke select, update, delete on all tables in schema public from anon;
