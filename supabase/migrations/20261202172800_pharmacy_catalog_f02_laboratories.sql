-- PHARMACY-CATALOG-F02: additive laboratory catalog foundation.
-- Draft until product/snapshot/delta clients, reports and portablity are integrated.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '2min';

create function private.normalize_pos_laboratory_name_key_v1(p_name text)
returns text language sql immutable strict set search_path = ''
as $function$
  select regexp_replace(
    lower(btrim(regexp_replace(translate(p_name,
      U&'\0009\000A\000B\000C\000D\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF',
      repeat(' ', 23)), ' +', ' ', 'g'))),
    '^(laboratorios|laboratorio|lab[.]?) (.+)$', '\2');
$function$;
revoke all on function private.normalize_pos_laboratory_name_key_v1(text)
  from public, anon, authenticated, service_role;

create table public.pos_laboratories (
  id text primary key,
  license_id uuid not null references public.licenses(id) on delete cascade,
  name text not null,
  name_key text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  server_version integer not null default 1 check (server_version >= 1),
  created_by_device_id uuid references public.license_devices(id),
  updated_by_device_id uuid references public.license_devices(id),
  created_by_staff_user_id uuid references public.license_staff_users(id),
  updated_by_staff_user_id uuid references public.license_staff_users(id),
  last_idempotency_key text,
  metadata jsonb not null default '{}'::jsonb,
  constraint pos_laboratories_name_key_valid check (
    name_key <> '' and name_key = private.normalize_pos_laboratory_name_key_v1(name)
  ),
  constraint pos_laboratories_license_id_id_unique unique (license_id, id),
  constraint pos_laboratories_license_name_key_unique unique (license_id, name_key)
);
create index pos_laboratories_license_updated_idx
  on public.pos_laboratories (license_id, updated_at, id);
alter table public.pos_laboratories enable row level security;
revoke all on public.pos_laboratories from public, anon, authenticated, service_role;

-- Keep the original laboratory text, including its casing and prefix.
-- Lock writers during the small deterministic backfill; fail rather than bypass
-- existing pharmacy guards or change any unrelated product attributes.
lock table public.pos_products in share row exclusive mode;
alter table public.pos_products add column laboratory_id text;
alter table public.pos_products add constraint pos_products_laboratory_license_fkey
  foreign key (license_id, laboratory_id)
  references public.pos_laboratories (license_id, id);
create index pos_products_license_laboratory_idx
  on public.pos_products (license_id, laboratory_id);

create temporary table pharmacy_f02_products_before on commit drop as
  select id, license_id, laboratory, to_jsonb(p) - 'laboratory_id' as original,
         private.normalize_pos_laboratory_name_key_v1(laboratory) as name_key,
         created_at
  from public.pos_products p
  where coalesce(private.normalize_pos_laboratory_name_key_v1(laboratory), '') <> '';

insert into public.pos_laboratories (id, license_id, name, name_key, created_at, metadata)
select 'lab_' || md5(license_id::text || ':' || name_key), license_id,
       laboratory, name_key, created_at, jsonb_build_object('source','legacy_backfill')
from (
  select distinct on (license_id, name_key) *
  from pg_temp.pharmacy_f02_products_before
  order by license_id, name_key, created_at, id
) canonical
on conflict (license_id, name_key) do nothing;

update public.pos_products p
set laboratory_id = l.id
from pg_temp.pharmacy_f02_products_before b
join public.pos_laboratories l
  on l.license_id = b.license_id and l.name_key = b.name_key
where p.id = b.id and p.license_id = b.license_id
  and p.laboratory_id is distinct from l.id;

do $verify$
begin
  if exists (
    select 1 from pg_temp.pharmacy_f02_products_before b
    left join public.pos_products p on p.id = b.id and p.license_id = b.license_id
    left join public.pos_laboratories l on l.id = p.laboratory_id and l.license_id = p.license_id
    where p.id is null or l.id is null or l.name_key is distinct from b.name_key
      or (to_jsonb(p) - 'laboratory_id') is distinct from b.original
  ) then
    raise exception 'PHARMACY_F02_BACKFILL_CONCILIATION_FAILED';
  end if;
end;
$verify$;

-- Resolve legacy text at the same database write boundary used by old clients.
-- An explicit ID is accepted only in its own license; archived references are
-- retained on existing products but cannot be newly assigned.
create function private.pharmacy_laboratory_write_guard_v1()
returns trigger language plpgsql security definer set search_path = ''
as $function$
declare
  v_key text;
  v_lab public.pos_laboratories;
  v_old_id text;
  v_new_identity boolean;
  v_created boolean := false;
begin
  if tg_op = 'UPDATE' then
    v_old_id := old.laboratory_id;
    if new.license_id = old.license_id
       and new.laboratory_id is not distinct from old.laboratory_id
       and new.laboratory is not distinct from old.laboratory then
      return new;
    end if;
  end if;
  v_key := coalesce(private.normalize_pos_laboratory_name_key_v1(new.laboratory), '');
  v_new_identity := new.laboratory_id is not null and
    (tg_op = 'INSERT' or new.laboratory_id is distinct from v_old_id);

  if v_new_identity then
    select * into v_lab from public.pos_laboratories
      where license_id = new.license_id and id = new.laboratory_id for share;
    if not found then raise exception 'PHARMACY_LABORATORY_REFERENCE_INVALID' using errcode = 'P0001'; end if;
    if not v_lab.is_active or v_lab.deleted_at is not null then
      raise exception 'PHARMACY_LABORATORY_ARCHIVED' using errcode = 'P0001';
    end if;
    if v_key <> '' and v_key <> v_lab.name_key then
      raise exception 'PHARMACY_LABORATORY_NAME_MISMATCH' using errcode = 'P0001';
    end if;
    new.laboratory := v_lab.name;
    return new;
  end if;

  if v_key = '' then
    new.laboratory_id := null;
    return new;
  end if;
  -- A legacy spelling change may refer to the same identity; keep raw text.
  select * into v_lab from public.pos_laboratories
    where license_id = new.license_id and name_key = v_key for share;
  if not found then
    insert into public.pos_laboratories (id, license_id, name, name_key, metadata)
    values ('lab_' || md5(new.license_id::text || ':' || v_key),
      new.license_id, new.laboratory, v_key, jsonb_build_object('source','legacy_product_write'))
    on conflict (license_id, name_key) do nothing returning * into v_lab;
    v_created := found;
    if not v_created then
      select * into strict v_lab from public.pos_laboratories
        where license_id = new.license_id and name_key = v_key for share;
    end if;
  end if;
  if (not v_lab.is_active or v_lab.deleted_at is not null)
      and v_lab.id is distinct from v_old_id then
    raise exception 'PHARMACY_LABORATORY_ARCHIVED' using errcode = 'P0001';
  end if;
  new.laboratory_id := v_lab.id;
  -- A newly resolved identity is included in future negotiated delta pulls.
  if v_created then
    perform private.record_pos_sync_event(new.license_id, 'laboratory', v_lab.id,
      'create', null, null, null, jsonb_build_object('source','legacy_product_write'), 1);
  end if;
  return new;
end;
$function$;
revoke all on function private.pharmacy_laboratory_write_guard_v1()
  from public, anon, authenticated, service_role;
create trigger pos_products_pharmacy_laboratory_write_guard_v1
  before insert or update of laboratory, laboratory_id, license_id on public.pos_products
  for each row execute function private.pharmacy_laboratory_write_guard_v1();

commit;
