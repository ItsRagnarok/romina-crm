-- Abonamentele ca pe site, mai mulți copii pe familie și vânzări de ebook-uri.
-- Rulează o singură dată: Supabase → SQL Editor → lipește tot fișierul → Run.
-- E scrisă ca să nu strice nimic dacă e rulată din nou (if not exists, update-uri care se repetă la fel).
--
-- Abonamente (ca în Wix): standard = STANDARD (1 copil, fostul „Club Poveste”),
-- family = FAMILY (2+ copii), materiale = Materiale educaționale, trial, none.
-- Planurile vechi live („Sesiuni live”) și program („Program (grupă)”) devin standard la membri.
-- La încasări, valorile vechi rămân cum sunt (istoric); aplicația le afișează cu numele vechi.
-- Prețurile nu stau în cod: aplicația le ia din offers (rândul cu crm_plan).

-- ---------- membri: mai mulți copii ----------
-- children = [{"name": "Matei", "age": 5}, ...]; grupa se calculează din vârstă.
-- child / age / group_no rămân și ele, ca oglindă a primului copil.
alter table public.members
  add column if not exists children jsonb not null default '[]'::jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'members_children_is_array') then
    alter table public.members
      add constraint members_children_is_array check (jsonb_typeof(children) = 'array');
  end if;
end $$;

-- copiii existenți: din child / age
update public.members
   set children = jsonb_build_array(jsonb_build_object('name', child, 'age', age))
 where children = '[]'::jsonb
   and coalesce(trim(child), '') <> '';

-- planurile vechi
update public.members set plan = 'standard' where plan in ('live', 'program');

comment on column public.members.plan is
  'standard | family | materiale | trial | none (live și program au devenit standard)';
comment on column public.members.children is
  'copiii familiei: [{"name": ..., "age": ...}]; child/age/group_no = primul copil';

-- ---------- încasări: abonament sau produs ----------
-- kind = abonament (prelungește accesul unui membru) sau produs (ebook, poate fi cumpărat
-- și de cineva care nu e membru: atunci member_id e null și se completează buyer_name/buyer_email).
alter table public.payments
  add column if not exists kind        text not null default 'abonament'
                                       check (kind in ('abonament', 'produs')),
  add column if not exists product_id  text,                       -- offers.id, fără FK: vânzarea rămâne și dacă produsul e șters
  add column if not exists buyer_name  text not null default '',
  add column if not exists buyer_email text not null default '';

create index if not exists payments_product_id_idx on public.payments (product_id);

comment on column public.payments.plan is
  'abonamentul plătit (standard | family | materiale; live/program la încasările vechi); gol la produse';
comment on column public.payments.kind is 'abonament | produs';

-- ---------- oferta: legătura abonamentelor Wix cu planurile din CRM ----------
update public.offers set crm_plan = 'standard'  where id = '01e82c02-d830-449e-aa22-95d5b869c937'; -- STANDARD, 350 RON/lună
update public.offers set crm_plan = 'family'    where id = 'd5959274-24bd-484f-b9b2-ed50d72da325'; -- FAMILY, 500 RON/lună
update public.offers set crm_plan = 'materiale' where id = '0a193710-724c-4d97-88c0-636ed305b5a6'; -- Materiale, 58 RON/lună

comment on column public.offers.crm_plan is
  'planul din CRM pentru abonamente (standard | family | materiale); null la ebook-uri';
