-- Only the budget clock changes. The sale keeps its existing period variable,
-- row locks and independent expiry clock. No historical rows are touched.
begin;
set local search_path = '';
create function private.pos_loyalty_budget_month_v1(p_license_id uuid, p_instant timestamptz)
returns date
language sql stable security invoker
set search_path = ''
as $month$
  select date_trunc('month', p_instant at time zone private.pos_cad_business_timezone(p_license_id))::date
$month$;
alter function private.pos_loyalty_budget_month_v1(uuid,timestamptz) owner to postgres;
revoke all on function private.pos_loyalty_budget_month_v1(uuid,timestamptz)
  from public, anon, authenticated, service_role;

do $guard$
declare
  target record;
  fn pg_proc;
  body text;
  rpc boolean;
  after_change boolean;
  anchor constant text := $a$date_trunc('month', clock_timestamp())::date$a$;
  usage_anchor constant text := 'select coalesce(b.used_amount, 0)';
begin
  if not exists (select from pg_constraint where conrelid='private.pos_loyalty_period_budgets'::regclass
    and contype='p' and pg_get_constraintdef(oid)='PRIMARY KEY (license_id, program_id, period_start)')
    or not exists (select from pg_attribute where attrelid='public.business_profiles'::regclass
      and attname='timezone' and not attisdropped)
  then raise exception 'Budget dependencies changed'; end if;

  foreach after_change in array array[false,true] loop
    for target in select * from (values
      ('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)',
       'd7213e1e0586abac5cde00559017e8fd','efc42d098dfbc414bca547a9b0076f32'),
      ('public.pos_loyalty_get_program_policy_v1(text,text,text,text)',
       'f44757ce088753f1f3663a61648f0cd3','7f83642a49c4beb000451528dafca6e9'),
      ('public.pos_loyalty_transition_program_v1(text,text,text,text,text,text,integer,text,text)',
       '30979fe23e387c3f36b9696aa4b5e63d','d7ff7a33ba1aea6e08d8bbaded9bbcea'),
      ('private.pos_cad_business_timezone(uuid)',
       '41493cda318d62fdf989182da5a96171','41493cda318d62fdf989182da5a96171'),
      ('private.pos_loyalty_budget_month_v1(uuid,timestamptz)',
       null,'34a1376aaff8a104d17aaf990fb4be8c')
    ) as expected(signature, prior, patched) loop
      select * into strict fn from pg_proc where oid=target.signature::regprocedure;
      body := pg_get_functiondef(fn.oid);
      rpc := fn.pronamespace='public'::regnamespace;
      if md5(body) is distinct from (case when after_change then target.patched else coalesce(target.prior,target.patched) end)
        or fn.proowner <> 'postgres'::regrole
        or fn.proconfig is distinct from array['search_path=""']
        or fn.prosecdef <> (target.prior is not null)
        or fn.proacl is null
        or exists (select from aclexplode(fn.proacl) where is_grantable or
          (grantee<>fn.proowner and (not rpc or grantee not in ('anon'::regrole,'authenticated'::regrole))))
        or has_function_privilege('anon',fn.oid,'EXECUTE') <> rpc
        or has_function_privilege('authenticated',fn.oid,'EXECUTE') <> rpc
        or has_function_privilege('service_role',fn.oid,'EXECUTE')
      then raise exception 'Loyalty budget catalog drift: %',target.signature; end if;

      if not after_change and target.prior <> target.patched then
        if array_length(string_to_array(body,anchor),1) is distinct from 2 then
          raise exception 'Unexpected calendar anchor: %',target.signature;
        end if;
        if fn.proname='pos_loyalty_get_program_policy_v1' then
          if array_length(string_to_array(body,usage_anchor),1) is distinct from 2 then
            raise exception 'Unexpected budget usage anchor';
          end if;
          -- Aggregate over zero or one PK match, including a missing new month.
          body := replace(body,usage_anchor,'select coalesce(max(b.used_amount), 0)');
        end if;
        -- Uncorrelated scalar subqueries evaluate the clock once per lookup.
        execute replace(body,anchor,case when rpc
          then '(select private.pos_loyalty_budget_month_v1(v_license_id, clock_timestamp()))'
          else 'private.pos_loyalty_budget_month_v1(p_license_id, clock_timestamp())' end);
      end if;
    end loop;
  end loop;
end;
$guard$;
commit;
