-- Grupele de vârstă ca pe vechea platformă Wix, reguli de abonament și reduceri.
-- Rulează după 20261210090000_plans_children_products.sql. Se poate rula de mai multe ori.

-- ---------- grupe de vârstă: Grupa 1 = 4–7 ani, Grupa 2 = 8–11 ani, Grupa 3 = 12+ ani ----------
-- Sub 4 ani intră tot în grupa 1; fără vârstă = fără grupă (null).
-- children = [{"name": ..., "age": ...}] nu păstrează grupa (se calculează din vârstă), deci rămâne neschimbat;
-- group_no e oglinda primului copil, iar age poate lipsi.
update public.members
   set group_no = case
         when age is null then null
         when age <= 7 then 1
         when age <= 11 then 2
         else 3
       end
 where group_no is distinct from case
         when age is null then null
         when age <= 7 then 1
         when age <= 11 then 2
         else 3
       end;

comment on column public.members.group_no is
  'grupa primului copil, din vârstă: 1 = 4–7 ani (și sub 4), 2 = 8–11 ani, 3 = 12+ ani; null = fără vârstă';

-- ---------- abonamente: regula STANDARD = 1 copil, FAMILY = 2+ copii ----------
-- Regula e verificată doar în aplicație (rândurile vechi o pot încălca și sunt marcate „verifică planul”),
-- deci nu există constrângere în baza de date pentru numărul de copii.
-- Singura verificare: planul e unul dintre cele cinci valide. Valorile necunoscute (rânduri foarte vechi)
-- trec întâi în „none”, ca ulterior orice modificare a unui membru (și sincronizarea) să nu fie respinsă.
update public.members set plan = 'none'
 where plan is null or plan not in ('standard', 'family', 'materiale', 'trial', 'none');
alter table public.members drop constraint if exists members_plan_check;
alter table public.members drop constraint if exists members_plan_valid;
alter table public.members
  add constraint members_plan_valid check (plan in ('standard', 'family', 'materiale', 'trial', 'none'));

-- ---------- reduceri și cupoane (ca pe Wix: FIIDE10, ACCES10, AUGUST21 = 100%, CLUB10 = 50% la Materiale) ----------
-- list_price = prețul înainte de reducere (null la încasările vechi, unde suma încasată era prețul întreg);
-- discount = reducerea în lei; amount rămâne suma încasată efectiv (list_price - discount), deci KPI-urile nu se schimbă.
alter table public.payments add column if not exists list_price numeric(10,2);
alter table public.payments add column if not exists discount numeric(10,2) not null default 0;
alter table public.payments add column if not exists coupon_code text not null default '';
alter table public.payments drop constraint if exists payments_discount_check;
alter table public.payments add constraint payments_discount_check check (discount >= 0);

-- preț special (preț vechi păstrat, ex. 100 sau 200 lei/lună pentru STANDARD); null = prețul standard
alter table public.members add column if not exists custom_price numeric(10,2);
alter table public.members drop constraint if exists members_custom_price_check;
alter table public.members add constraint members_custom_price_check check (custom_price is null or custom_price >= 0);
