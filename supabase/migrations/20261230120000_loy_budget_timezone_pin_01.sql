-- LOY-BUDGET-TIMEZONE-PIN-01. Requires the exact #751 calendar contract.
begin;
set local search_path = '';
set local lock_timeout = '5s';
lock table private.pos_loyalty_programs in access exclusive mode;

do $before$
declare
  target record;
  fn pg_proc;
  rpc boolean;
begin
  if not (
    exists(select from pg_constraint where conrelid='private.pos_loyalty_programs'::regclass
    and pg_get_constraintdef(oid)='UNIQUE (license_id, program_key)')
  and exists(select from pg_trigger where tgrelid='private.pos_loyalty_programs'::regclass
    and tgenabled='O' and md5(pg_get_triggerdef(oid))='77596080406f457c2a115c0d0d2b6b97')
  and exists(select from pg_constraint where conrelid='private.pos_loyalty_period_budgets'::regclass
    and contype='p' and pg_get_constraintdef(oid)='PRIMARY KEY (license_id, program_id, period_start)')
  and exists(select from pg_attribute where attrelid='public.business_profiles'::regclass
    and attname='timezone' and not attisdropped)
  ) then raise exception 'Loyalty calendar dependency drift'; end if;
  for target in select * from (values
    ('private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text)',
     'efc42d098dfbc414bca547a9b0076f32','efc42d098dfbc414bca547a9b0076f32'),
    ('public.pos_loyalty_get_program_policy_v1(text,text,text,text)',
     '7f83642a49c4beb000451528dafca6e9','67f4612e1ac3697b2604add3dbef9ab6'),
    ('public.pos_loyalty_transition_program_v1(text,text,text,text,text,text,integer,text,text)',
     'd7ff7a33ba1aea6e08d8bbaded9bbcea','61832a2bc909573951aa02c571cb4e72'),
    ('public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb)',
     'eb6b7919e134bb323a727cdd52794af1','eb6b7919e134bb323a727cdd52794af1'),
    ('private.pos_cad_business_timezone(uuid)',
     '41493cda318d62fdf989182da5a96171','41493cda318d62fdf989182da5a96171'),
    ('private.pos_loyalty_guard_active_fin01_v2_v1()',
     '4c364c882a29a0521b5a2fdd47e8b3f2','4c364c882a29a0521b5a2fdd47e8b3f2'),
    ('private.pos_loyalty_budget_month_v1(uuid,timestamptz)',
     '34a1376aaff8a104d17aaf990fb4be8c','1ce0c6bbbcc728d7935a5a4ee57923e1'),
    ('private.pos_loyalty_pin_budget_timezone_v1()',
     null,'efc12d2d64d1499db69bca9acbebf58b')
  ) as expected(signature, prior, patched) loop
    if target.prior is null then
      if to_regprocedure(target.signature) is not null then raise exception 'Unexpected pin function'; end if;
      continue;
    end if;
    select * into strict fn from pg_proc where oid=target.signature::regprocedure;
    rpc := fn.pronamespace='public'::regnamespace;
    if md5(pg_get_functiondef(fn.oid)) is distinct from target.prior
      or fn.proowner <> 'postgres'::regrole or fn.proconfig is distinct from array['search_path=""']
      or fn.prosecdef <> (fn.proname<>'pos_loyalty_budget_month_v1')
      or fn.proacl is null or exists(select from aclexplode(fn.proacl) where is_grantable or
        (grantee<>fn.proowner and (not rpc or grantee not in ('anon'::regrole,'authenticated'::regrole))))
      or has_function_privilege('anon',fn.oid,'EXECUTE') <> rpc
      or has_function_privilege('authenticated',fn.oid,'EXECUTE') <> rpc
      or has_function_privilege('service_role',fn.oid,'EXECUTE')
    then raise exception 'Unexpected calendar dependency: %',target.signature; end if;
  end loop;
end;
$before$;

-- Serialize initialization with lifecycle writers. No profile or financial writes.
alter table private.pos_loyalty_programs add column budget_timezone text;

update private.pos_loyalty_programs
set budget_timezone = private.pos_cad_business_timezone(license_id)
where program_key = 'pharmacy.wallet' and status <> 'draft';

alter table private.pos_loyalty_programs add constraint pos_loyalty_budget_timezone_state
check (case when program_key = 'pharmacy.wallet' and status <> 'draft'
  then budget_timezone is not null and btrim(budget_timezone) <> ''
  else budget_timezone is null end);

-- The lifecycle UPDATE already holds the program lock. Seal the zone in that
-- same statement, also covering any direct insert/status writer. Closing a
-- never-activated draft records its final reference without enabling issuance.
create function private.pos_loyalty_pin_budget_timezone_v1()
returns trigger language plpgsql security definer set search_path = ''
as $pin$
begin
  if tg_op = 'UPDATE' then
    if old.program_key = 'pharmacy.wallet' and
      (new.license_id, new.id, new.program_key, new.budget_timezone) is distinct from
      (old.license_id, old.id, old.program_key, old.budget_timezone) then
      raise exception 'LOYALTY_BUDGET_CALENDAR_IMMUTABLE';
    end if;
    if old.budget_timezone is not null then return new; end if;
  end if;
  if new.program_key = 'pharmacy.wallet' then
    if new.budget_timezone is not null then raise exception 'LOYALTY_BUDGET_CALENDAR_SERVER_ONLY'; end if;
    if new.status <> 'draft' then
      new.budget_timezone := private.pos_cad_business_timezone(new.license_id);
    end if;
  end if;
  return new;
end;
$pin$;
alter function private.pos_loyalty_pin_budget_timezone_v1() owner to postgres;
revoke all on function private.pos_loyalty_pin_budget_timezone_v1() from public, anon, authenticated, service_role;
create trigger pos_loyalty_pin_budget_timezone_v1
before insert or update on private.pos_loyalty_programs
for each row execute function private.pos_loyalty_pin_budget_timezone_v1();

-- (license_id, program_key) is unique. A missing program is not a draft.
create or replace function private.pos_loyalty_budget_month_v1(p_license_id uuid, p_instant timestamptz)
returns date language plpgsql stable security invoker set search_path = ''
as $month$
declare
  zone_name text;
begin
  select case when p.status = 'draft' then private.pos_cad_business_timezone(p_license_id)
              else p.budget_timezone end
    into strict zone_name
  from private.pos_loyalty_programs p
  where p.license_id = p_license_id and p.program_key = 'pharmacy.wallet';
  if zone_name is null or p_instant is null then raise exception 'LOYALTY_BUDGET_CONTEXT_REQUIRED'; end if;
  return date_trunc('month', p_instant at time zone zone_name)::date;
end;
$month$;

-- Return server evidence without accepting new arguments or changing the
-- idempotency hash. Legacy recorded responses may omit both fields.
do $patch$
declare
  change record;
  body text;
begin
  for change in select * from (values
    ('public.pos_loyalty_get_program_policy_v1(text,text,text,text)',
     $a$'program_id', null, 'unit_code', 'MXN',$a$,
     $b$'budget_timezone', private.pos_cad_business_timezone(v_license_id),$b$),
    ('public.pos_loyalty_get_program_policy_v1(text,text,text,text)',
     $a$'program_id', v_program.id, 'unit_code', v_program.unit_code,$a$,
     $b$'budget_timezone', coalesce(v_program.budget_timezone, private.pos_cad_business_timezone(v_license_id)),
    'business_timezone', private.pos_cad_business_timezone(v_license_id),$b$),
    ('public.pos_loyalty_transition_program_v1(text,text,text,text,text,text,integer,text,text)',
     $a$and p.current_policy_version = p_expected_policy_version;$a$,
     $b$returning p.budget_timezone into v_program.budget_timezone;$b$),
    ('public.pos_loyalty_transition_program_v1(text,text,text,text,text,text,integer,text,text)',
     $a$'success', true, 'transition', p_transition,$a$,
     $b$'budget_timezone', v_program.budget_timezone,
      'business_timezone', private.pos_cad_business_timezone(v_license_id),$b$)
  ) as changes(signature, anchor, addition) loop
    body := pg_get_functiondef(change.signature::regprocedure);
    if array_length(string_to_array(body,change.anchor),1) is distinct from 2 then
      raise exception 'Unexpected calendar anchor: %',change.signature;
    end if;
    execute replace(body,change.anchor,rtrim(change.anchor,';') || chr(10) || '      ' || change.addition);
  end loop;
end;
$patch$;

do $after$
begin
  if exists (
    select from private.pos_loyalty_programs p
    where p.program_key='pharmacy.wallet' and p.status<>'draft'
      and (p.budget_timezone is distinct from private.pos_cad_business_timezone(p.license_id)
        or not exists (select from pg_timezone_names z where z.name=p.budget_timezone))
  ) then raise exception 'Unverified wallet calendar'; end if;
  if exists (select from (values
    ('public.pos_loyalty_get_program_policy_v1(text,text,text,text)','67f4612e1ac3697b2604add3dbef9ab6'),
    ('public.pos_loyalty_transition_program_v1(text,text,text,text,text,text,integer,text,text)','61832a2bc909573951aa02c571cb4e72'),
    ('private.pos_loyalty_budget_month_v1(uuid,timestamptz)','1ce0c6bbbcc728d7935a5a4ee57923e1'),
    ('private.pos_loyalty_pin_budget_timezone_v1()','efc12d2d64d1499db69bca9acbebf58b')
  ) as expected(signature, digest)
  where md5(pg_get_functiondef(signature::regprocedure)) is distinct from digest)
  then raise exception 'Unexpected calendar patch'; end if;
end;
$after$;
commit;
