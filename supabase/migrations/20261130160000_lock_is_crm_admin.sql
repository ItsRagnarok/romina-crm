-- is_crm_admin() e SECURITY DEFINER; vizitatorii nelogați (anon) nu au ce face cu ea.
-- Rolul authenticated păstrează EXECUTE: politicile RLS o apelează în numele lui.
revoke execute on function public.is_crm_admin() from public, anon;
grant execute on function public.is_crm_admin() to authenticated;
