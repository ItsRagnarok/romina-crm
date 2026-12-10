-- Formularele publice (anon) pot scrie doar câmpurile de formular, nu și id/created.
-- Motiv: un id ales de vizitator ajungea în atributele HTML ale CRM-ului.
-- În plus, limite de lungime verificate de baza de date (cele din browser se pot ocoli).

revoke insert on public.bookings from anon;
grant insert (parent, contact, child, age, slot, status) on public.bookings to anon;

revoke insert on public.mastermind_interest from anon;
grant insert (name, email, note) on public.mastermind_interest to anon;

alter table public.bookings drop constraint if exists bookings_len_chk;
alter table public.bookings add constraint bookings_len_chk check (
  char_length(parent) <= 120 and char_length(contact) <= 200
  and char_length(child) <= 120 and char_length(slot) <= 20
  and char_length(status) <= 20
) not valid;

alter table public.mastermind_interest drop constraint if exists mastermind_interest_len_chk;
alter table public.mastermind_interest add constraint mastermind_interest_len_chk check (
  char_length(name) <= 120 and char_length(email) <= 200 and char_length(note) <= 2000
) not valid;
