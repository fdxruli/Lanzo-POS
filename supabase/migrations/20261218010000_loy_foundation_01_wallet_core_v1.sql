-- LOY-FOUNDATION-01
-- Generic, tenant-scoped loyalty ledger with a dormant Pharmacy Pro wallet adapter.
-- No historical sales are backfilled and the pharmacy program starts in draft.

begin;

alter table public.pos_cash_sessions
  add column if not exists loyalty_wallet_sales_total numeric not null default 0;

do $cash_check$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.pos_cash_sessions'::regclass
      and conname = 'pos_cash_sessions_loyalty_wallet_sales_nonnegative'
  ) then
    alter table public.pos_cash_sessions
      add constraint pos_cash_sessions_loyalty_wallet_sales_nonnegative
      check (loyalty_wallet_sales_total >= 0) not valid;
    alter table public.pos_cash_sessions
      validate constraint pos_cash_sessions_loyalty_wallet_sales_nonnegative;
  end if;
end;
$cash_check$;

-- These parent identifiers are globally primary-keyed today. The composite
-- keys let new loyalty rows prove that a referenced sale/customer belongs to
-- the same license without changing either table's existing identity.
create unique index if not exists idx_pos_customers_license_id_id
  on public.pos_customers (license_id, id);
create unique index if not exists idx_pos_sales_license_id_id
  on public.pos_sales (license_id, id);

create table if not exists private.pos_loyalty_programs (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null references public.licenses(id) on delete cascade,
  program_key text not null,
  adapter_key text not null,
  unit_code text not null,
  status text not null default 'draft'
    check (status in ('draft', 'active', 'suspended', 'closed')),
  current_policy_version integer not null default 0 check (current_policy_version >= 0),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (license_id, id),
  unique (license_id, program_key)
);

create table if not exists private.pos_loyalty_program_policies (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null,
  program_id uuid not null,
  version integer not null check (version > 0),
  policy jsonb not null check (jsonb_typeof(policy) = 'object'),
  created_by_actor_key text,
  created_by_device_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  unique (license_id, program_id, version),
  unique (license_id, program_id, id),
  foreign key (license_id, program_id)
    references private.pos_loyalty_programs(license_id, id) on delete restrict
);

create table if not exists private.pos_loyalty_accounts (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null,
  program_id uuid not null,
  customer_id text not null,
  unit_code text not null,
  spendable_balance numeric(20, 6) not null default 0 check (spendable_balance >= 0),
  deficit_balance numeric(20, 6) not null default 0 check (deficit_balance >= 0),
  status text not null default 'active' check (status in ('active', 'blocked', 'closed')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (license_id, id),
  unique (license_id, program_id, id),
  unique (license_id, program_id, customer_id),
  foreign key (license_id, program_id)
    references private.pos_loyalty_programs(license_id, id) on delete restrict,
  foreign key (license_id, customer_id)
    references public.pos_customers(license_id, id) on delete restrict
);

create table if not exists private.pos_loyalty_entries (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null,
  program_id uuid not null,
  account_id uuid not null,
  policy_version integer not null check (policy_version >= 0),
  event_type text not null check (event_type in (
    'earn', 'redeem', 'expiry', 'issuance_reversal', 'redemption_restitution',
    'deficit', 'deficit_recovery', 'deficit_reversal', 'restitution_expired'
  )),
  unit_code text not null,
  amount numeric(20, 6) not null check (amount > 0),
  idempotency_key text not null,
  operation_key text,
  request_hash text,
  source_sale_id text,
  reference_entry_id uuid,
  expires_at timestamptz,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default clock_timestamp(),
  unique (license_id, id),
  unique (license_id, program_id, account_id, id),
  unique (license_id, idempotency_key),
  foreign key (license_id, program_id)
    references private.pos_loyalty_programs(license_id, id) on delete restrict,
  foreign key (license_id, program_id, account_id)
    references private.pos_loyalty_accounts(license_id, program_id, id) on delete restrict,
  foreign key (license_id, source_sale_id)
    references public.pos_sales(license_id, id) on delete restrict,
  foreign key (license_id, program_id, account_id, reference_entry_id)
    references private.pos_loyalty_entries(license_id, program_id, account_id, id) on delete restrict
);

create table if not exists private.pos_loyalty_rights_lots (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null,
  program_id uuid not null,
  account_id uuid not null,
  source_entry_id uuid not null,
  unit_code text not null,
  granted_amount numeric(20, 6) not null check (granted_amount > 0),
  available_amount numeric(20, 6) not null check (available_amount >= 0),
  spent_amount numeric(20, 6) not null default 0 check (spent_amount >= 0),
  expired_amount numeric(20, 6) not null default 0 check (expired_amount >= 0),
  reversed_amount numeric(20, 6) not null default 0 check (reversed_amount >= 0),
  expires_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  check (granted_amount = available_amount + spent_amount + expired_amount + reversed_amount),
  unique (license_id, id),
  unique (license_id, program_id, account_id, id),
  unique (license_id, source_entry_id),
  unique (license_id, program_id, account_id, source_entry_id),
  foreign key (license_id, program_id)
    references private.pos_loyalty_programs(license_id, id) on delete restrict,
  foreign key (license_id, program_id, account_id)
    references private.pos_loyalty_accounts(license_id, program_id, id) on delete restrict,
  foreign key (license_id, program_id, account_id, source_entry_id)
    references private.pos_loyalty_entries(license_id, program_id, account_id, id) on delete restrict
);

create table if not exists private.pos_loyalty_redemption_allocations (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null,
  program_id uuid not null,
  account_id uuid not null,
  redemption_entry_id uuid not null,
  rights_lot_id uuid not null,
  amount numeric(20, 6) not null check (amount > 0),
  restored_amount numeric(20, 6) not null default 0 check (restored_amount >= 0 and restored_amount <= amount),
  created_at timestamptz not null default clock_timestamp(),
  unique (license_id, program_id, account_id, redemption_entry_id, rights_lot_id),
  foreign key (license_id, program_id, account_id, redemption_entry_id)
    references private.pos_loyalty_entries(license_id, program_id, account_id, id) on delete restrict,
  foreign key (license_id, program_id, account_id, rights_lot_id)
    references private.pos_loyalty_rights_lots(license_id, program_id, account_id, id) on delete restrict
);

create table if not exists private.pos_loyalty_period_budgets (
  license_id uuid not null,
  program_id uuid not null,
  period_start date not null,
  policy_version integer not null check (policy_version > 0),
  budget_limit numeric(20, 6) not null check (budget_limit >= 0),
  used_amount numeric(20, 6) not null default 0 check (used_amount >= 0 and used_amount <= budget_limit),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (license_id, program_id, period_start),
  foreign key (license_id, program_id)
    references private.pos_loyalty_programs(license_id, id) on delete restrict,
  foreign key (license_id, program_id, policy_version)
    references private.pos_loyalty_program_policies(license_id, program_id, version) on delete restrict
);

-- This short-lived marker is created only by the authenticated FIN01 v2 wrapper.
-- It is bound to the current transaction, tenant, signed request and sale id.
create table if not exists private.pos_loyalty_fin01_authorizations (
  transaction_id bigint not null,
  license_id uuid not null,
  operation_key text not null,
  request_hash text not null,
  operation_type text not null check (operation_type in ('sale.cashier', 'sale.cashier_inventory')),
  sale_id text not null,
  customer_id text,
  wallet_amount numeric(20, 6) not null default 0 check (wallet_amount >= 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (transaction_id, license_id, sale_id),
  foreign key (license_id, sale_id)
    references public.pos_sales(license_id, id) on delete restrict deferrable initially deferred,
  foreign key (license_id, customer_id)
    references public.pos_customers(license_id, id) on delete restrict
);

create index if not exists idx_pos_loyalty_entries_account_created
  on private.pos_loyalty_entries (license_id, account_id, created_at desc, id desc);
create index if not exists idx_pos_loyalty_entries_sale
  on private.pos_loyalty_entries (license_id, source_sale_id, event_type)
  where source_sale_id is not null;
create index if not exists idx_pos_loyalty_rights_fefo
  on private.pos_loyalty_rights_lots (license_id, account_id, expires_at, created_at, id)
  where available_amount > 0;
create index if not exists idx_pos_loyalty_rights_program_expiry
  on private.pos_loyalty_rights_lots (license_id, program_id, expires_at)
  where available_amount > 0;

alter table private.pos_loyalty_programs enable row level security;
alter table private.pos_loyalty_program_policies enable row level security;
alter table private.pos_loyalty_accounts enable row level security;
alter table private.pos_loyalty_entries enable row level security;
alter table private.pos_loyalty_rights_lots enable row level security;
alter table private.pos_loyalty_redemption_allocations enable row level security;
alter table private.pos_loyalty_period_budgets enable row level security;
alter table private.pos_loyalty_fin01_authorizations enable row level security;

revoke all on private.pos_loyalty_programs, private.pos_loyalty_program_policies,
  private.pos_loyalty_accounts, private.pos_loyalty_entries, private.pos_loyalty_rights_lots,
  private.pos_loyalty_redemption_allocations, private.pos_loyalty_period_budgets,
  private.pos_loyalty_fin01_authorizations from public, anon, authenticated, service_role;

comment on table private.pos_loyalty_programs is
  'Tenant-scoped generic loyalty programs. LOY-FOUNDATION-01 creates only a dormant Pharmacy Pro draft.';
comment on table private.pos_loyalty_entries is
  'Append-only loyalty economic events; corrections are compensating entries, never in-place balance edits.';
comment on table private.pos_loyalty_rights_lots is
  'Expiry-aware reward rights. Lock the parent account before mutating lots; consume by FEFO.';
comment on column public.pos_cash_sessions.loyalty_wallet_sales_total is
  'Wallet tender recorded separately from physical cash and external non-cash payments.';

create or replace function private.pos_loyalty_default_pharmacy_policy_v1()
returns jsonb
language sql
immutable
set search_path = ''
as $function$
  select jsonb_build_object(
    'reference_reward_rate_percent', 2,
    'margin_tiers', jsonb_build_array(
      jsonb_build_object('minimum_margin_percent', 15, 'reward_rate_percent', 1),
      jsonb_build_object('minimum_margin_percent', 25, 'reward_rate_percent', 2),
      jsonb_build_object('minimum_margin_percent', 40, 'reward_rate_percent', 3)
    ),
    'expiry_days', 180,
    'minimum_available_balance', 10,
    'maximum_redemption_percent', 20,
    'monthly_budget', 0,
    'maximum_reward_per_sale', 500,
    'issuance_enabled', true,
    'redemption_enabled', true,
    'excluded_product_ids', '[]'::jsonb,
    'excluded_category_ids', '[]'::jsonb,
    'excluded_laboratory_ids', '[]'::jsonb
  );
$function$;

create or replace function private.pos_loyalty_license_eligible_v1(p_license_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.licenses l
    join public.plans p on p.id = l.plan_id
    join public.business_profiles b on b.license_id = l.id
    where l.id = p_license_id
      and l.status = 'active'
      and l.license_type = 'subscription'
      and (l.expires_at is null or l.expires_at >= now())
      and p.code = 'pro_monthly'
      and coalesce(b.business_type @> array['farmacia'::public.business_category], false)
      and coalesce(((coalesce(p.features, '{}'::jsonb) || coalesce(l.features, '{}'::jsonb))->>'cloud_pos_sync') = 'true', false)
      and coalesce(((coalesce(p.features, '{}'::jsonb) || coalesce(l.features, '{}'::jsonb))->>'cloud_sales_sync_base') = 'true', false)
      and coalesce(((coalesce(p.features, '{}'::jsonb) || coalesce(l.features, '{}'::jsonb))->>'cloud_sales_cashier') = 'true', false)
      and coalesce(((coalesce(p.features, '{}'::jsonb) || coalesce(l.features, '{}'::jsonb))->>'cloud_cash_sync') = 'true', false)
  );
$function$;

create or replace function private.pos_loyalty_request_has_wallet_v1(p_request jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $function$
  select exists (
    select 1
    from jsonb_array_elements(
      case when jsonb_typeof(p_request->'payments') = 'array' then p_request->'payments' else '[]'::jsonb end
    ) as payments(payment)
    where lower(coalesce(payment->>'method', payment->>'payment_method', payment->>'paymentMethod', '')) = 'loyalty_wallet'
  );
$function$;

create or replace function private.pos_loyalty_fin01_authorized_v1(
  p_license_id uuid,
  p_sale_id text,
  p_wallet_amount numeric default null
)
returns boolean
language sql
volatile
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from private.pos_loyalty_fin01_authorizations a
    where a.transaction_id = txid_current()
      and a.license_id = p_license_id
      and a.sale_id = p_sale_id
      and (p_wallet_amount is null or a.wallet_amount = p_wallet_amount)
  );
$function$;

create or replace function private.pos_loyalty_sale_lines_v1(
  p_license_id uuid,
  p_sale_id text,
  p_policy jsonb
)
returns table (
  sale_item_id text,
  product_id text,
  eligible_amount numeric,
  verified_cost numeric,
  eligible boolean,
  exclusion_reason text
)
language sql
stable
security definer
set search_path = ''
as $function$
  with sale_totals as (
    select s.license_id, s.id, s.discount_total,
      greatest(round((s.discount_total - coalesce(sum(i.discount_amount), 0)) * 100), 0)::numeric as global_discount_cents,
      coalesce(sum(greatest(round(i.line_total * 100), 0)), 0)::numeric as basis_cents
    from public.pos_sales s
    join public.pos_sale_items i on i.license_id = s.license_id and i.sale_id = s.id
    where s.license_id = p_license_id and s.id = p_sale_id
    group by s.license_id, s.id, s.discount_total
  ), line_basis as (
    select i.id, i.product_id, i.category_id, i.laboratory_id_snapshot,
      i.laboratory_name_snapshot, i.rubro, i.quantity, i.unit_cost,
      greatest(round(i.line_total * 100), 0)::numeric as line_cents,
      least(t.global_discount_cents, t.basis_cents) as discount_cents,
      t.basis_cents,
      case when t.basis_cents > 0 then
        floor(least(t.global_discount_cents, t.basis_cents) * greatest(round(i.line_total * 100), 0) / t.basis_cents)
      else 0 end as discount_floor,
      case when t.basis_cents > 0 then
        mod(least(t.global_discount_cents, t.basis_cents) * greatest(round(i.line_total * 100), 0), t.basis_cents)
      else 0 end as discount_remainder,
      p.id as catalog_product_id, p.category_id as catalog_category_id,
      p.laboratory_id as catalog_laboratory_id, p.requires_prescription, p.prescription_type,
      p.deleted_at as product_deleted_at,
      coalesce(m.movement_count, 0) as movement_count,
      coalesce(m.movement_quantity, 0) as movement_quantity,
      m.movement_cost, m.invalid_movement_cost,
      coalesce(p.category_id, '') as required_category_id
    from public.pos_sale_items i
    join sale_totals t on t.license_id = i.license_id and t.id = i.sale_id
    left join public.pos_products p on p.license_id = i.license_id and p.id = i.product_id
    left join lateral (
      select count(*)::integer as movement_count,
        coalesce(sum(abs(im.quantity)), 0) as movement_quantity,
        sum(abs(im.total_cost)) filter (where im.total_cost is not null) as movement_cost,
        bool_or(im.total_cost is null) as invalid_movement_cost
      from public.pos_inventory_movements im
      where im.license_id = i.license_id and im.sale_id = i.sale_id and im.sale_item_id = i.id
        and im.movement_type = 'sale_out'
    ) m on true
    where i.license_id = p_license_id and i.sale_id = p_sale_id
  ), discount_ranked as (
    select b.*,
      row_number() over (order by b.discount_remainder desc, b.id asc) as remainder_rank,
      b.discount_cents - sum(b.discount_floor) over () as cents_left
    from line_basis b
  ), discounted as (
    select d.*,
      greatest(d.line_cents - d.discount_floor - case when d.remainder_rank <= d.cents_left then 1 else 0 end, 0) as net_cents
    from discount_ranked d
  ), classified as (
    select d.*,
      case
        when d.product_id is null or d.catalog_product_id is null or d.product_deleted_at is not null then 'product_unverified'
        when d.category_id is null or d.catalog_category_id is null or d.category_id <> d.catalog_category_id then 'category_unverified'
        when d.requires_prescription is true then 'prescription_restricted'
        when lower(coalesce(d.prescription_type, '')) in ('antibiotic', 'controlled', 'prescription') then 'prescription_restricted'
        when d.requires_prescription is distinct from false or lower(coalesce(d.prescription_type, '')) <> 'otc' then 'prescription_class_unverified'
        when (p_policy->'excluded_product_ids') ? d.product_id then 'product_excluded'
        when (p_policy->'excluded_category_ids') ? d.category_id then 'category_excluded'
        when (p_policy->'excluded_laboratory_ids') ? coalesce(d.laboratory_id_snapshot, d.catalog_laboratory_id, '') then 'laboratory_excluded'
        when d.movement_count > 0 and (d.invalid_movement_cost is true or abs(d.movement_quantity - d.quantity) > 0.000001 or coalesce(d.movement_cost, 0) <= 0) then 'inventory_cost_unverified'
        when d.movement_count = 0 and (d.unit_cost is null or d.unit_cost <= 0) then 'historical_cost_unverified'
        else null
      end as reason
    from discounted d
  )
  select c.id, c.product_id,
    c.net_cents / 100,
    case when c.movement_count > 0 then c.movement_cost else c.unit_cost * c.quantity end,
    c.reason is null and c.net_cents > 0,
    c.reason
  from classified c;
$function$;

create or replace function private.pos_loyalty_expire_account_v1(
  p_license_id uuid,
  p_program_id uuid,
  p_account_id uuid
)
returns numeric
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_lot record;
  v_amount numeric(20, 6);
  v_inserted integer;
  v_expired numeric(20, 6) := 0;
begin
  -- Callers lock the account first; all wallet paths use account -> lots -> budget order.
  for v_lot in
    select r.*
    from private.pos_loyalty_rights_lots r
    where r.license_id = p_license_id
      and r.program_id = p_program_id
      and r.account_id = p_account_id
      and r.available_amount > 0
      and r.expires_at is not null
      and r.expires_at <= clock_timestamp()
    order by r.expires_at, r.created_at, r.id
    for update
  loop
    v_amount := v_lot.available_amount;
    insert into private.pos_loyalty_entries (
      license_id, program_id, account_id, policy_version, event_type, unit_code,
      amount, idempotency_key, source_sale_id, reference_entry_id,
      metadata
    )
    select p_license_id, p_program_id, p_account_id, e.policy_version, 'expiry',
      v_lot.unit_code, v_amount, 'expiry:' || v_lot.id::text, e.source_sale_id,
      v_lot.source_entry_id, jsonb_build_object('rights_lot_id', v_lot.id)
    from private.pos_loyalty_entries e
    where e.license_id = p_license_id and e.id = v_lot.source_entry_id
    on conflict (license_id, idempotency_key) do nothing;
    get diagnostics v_inserted = row_count;
    if v_inserted > 0 then
      update private.pos_loyalty_rights_lots
      set available_amount = 0,
          expired_amount = expired_amount + v_amount
      where license_id = p_license_id and id = v_lot.id;
      update private.pos_loyalty_accounts
      set spendable_balance = spendable_balance - v_amount,
          updated_at = clock_timestamp()
      where license_id = p_license_id and id = p_account_id;
      v_expired := v_expired + v_amount;
    end if;
  end loop;
  return v_expired;
end;
$function$;

create or replace function public.pos_loyalty_get_program_policy_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_program private.pos_loyalty_programs;
  v_policy jsonb;
begin
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_pos_permission(v_context, 'settings_controls');
  v_license_id := (v_context->>'license_id')::uuid;
  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    return jsonb_build_object('success', false, 'code', 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED');
  end if;

  select * into v_program
  from private.pos_loyalty_programs p
  where p.license_id = v_license_id and p.program_key = 'pharmacy.wallet'
  for share;
  if v_program.id is null then
    return jsonb_build_object(
      'success', true, 'program_status', 'draft', 'policy_version', 0,
      'program_id', null, 'unit_code', 'MXN',
      'policy', private.pos_loyalty_default_pharmacy_policy_v1()
    );
  end if;
  select p.policy into v_policy
  from private.pos_loyalty_program_policies p
  where p.license_id = v_license_id
    and p.program_id = v_program.id
    and p.version = v_program.current_policy_version;
  return jsonb_build_object(
    'success', true, 'program_status', v_program.status,
    'policy_version', v_program.current_policy_version,
    'program_id', v_program.id, 'unit_code', v_program.unit_code,
    'policy', coalesce(v_policy, private.pos_loyalty_default_pharmacy_policy_v1()),
    'account_count', (select count(*) from private.pos_loyalty_accounts a
      where a.license_id = v_license_id and a.program_id = v_program.id),
    'spendable_balance_total', (select coalesce(sum(r.available_amount), 0)
      from private.pos_loyalty_rights_lots r
      where r.license_id = v_license_id and r.program_id = v_program.id
        and r.available_amount > 0
        and (r.expires_at is null or r.expires_at > clock_timestamp())),
    'deficit_balance_total', (select coalesce(sum(a.deficit_balance), 0)
      from private.pos_loyalty_accounts a where a.license_id = v_license_id and a.program_id = v_program.id),
    'monthly_budget_used', (select coalesce(b.used_amount, 0)
      from private.pos_loyalty_period_budgets b
      where b.license_id = v_license_id and b.program_id = v_program.id
        and b.period_start = date_trunc('month', clock_timestamp())::date),
    'monthly_budget_limit', coalesce((v_policy->>'monthly_budget')::numeric, 0)
  );
end;
$function$;

create or replace function public.pos_loyalty_save_program_policy_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_expected_version integer default 0,
  p_policy jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_program private.pos_loyalty_programs;
  v_input jsonb;
  v_policy jsonb;
  v_version integer;
  v_tier jsonb;
  v_margin numeric;
  v_rate numeric;
  v_last_margin numeric := -1;
  v_idx integer;
  v_monthly_budget numeric;
  v_maximum_reward numeric;
  v_minimum_available_balance numeric;
  v_maximum_redemption numeric;
  v_reference_rate numeric;
  v_expiry_days integer;
  v_actor_key text;
  v_device_id uuid;
begin
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_pos_permission(v_context, 'settings_controls');
  v_license_id := (v_context->>'license_id')::uuid;
  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    raise exception 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_policy) <> 'object' then
    raise exception 'LOYALTY_POLICY_INVALID' using errcode = 'P0001';
  end if;

  v_input := private.pos_loyalty_default_pharmacy_policy_v1() || p_policy;
  if exists (
    select 1 from jsonb_object_keys(p_policy) as keys(key)
    where key not in (
      'reference_reward_rate_percent', 'margin_tiers', 'expiry_days',
      'minimum_available_balance', 'maximum_redemption_percent', 'monthly_budget',
      'maximum_reward_per_sale', 'issuance_enabled', 'redemption_enabled',
      'excluded_product_ids', 'excluded_category_ids', 'excluded_laboratory_ids'
    )
  ) then
    raise exception 'LOYALTY_POLICY_FIELD_NOT_ALLOWED' using errcode = 'P0001';
  end if;
  if jsonb_typeof(v_input->'margin_tiers') <> 'array'
     or jsonb_array_length(v_input->'margin_tiers') <> 3
     or jsonb_typeof(v_input->'issuance_enabled') <> 'boolean'
     or jsonb_typeof(v_input->'redemption_enabled') <> 'boolean' then
    raise exception 'LOYALTY_POLICY_INVALID' using errcode = 'P0001';
  end if;
  if not coalesce((v_input->>'expiry_days') ~ '^([1-9][0-9]{0,3})$', false)
     or not coalesce((v_input->>'monthly_budget') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'maximum_reward_per_sale') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'minimum_available_balance') ~ '^[0-9]{1,12}([.][0-9]{1,2})?$', false)
     or not coalesce((v_input->>'maximum_redemption_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false)
     or not coalesce((v_input->>'reference_reward_rate_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false) then
    raise exception 'LOYALTY_POLICY_NUMBER_INVALID' using errcode = 'P0001';
  end if;
  v_expiry_days := (v_input->>'expiry_days')::integer;
  v_monthly_budget := (v_input->>'monthly_budget')::numeric;
  v_maximum_reward := (v_input->>'maximum_reward_per_sale')::numeric;
  v_minimum_available_balance := (v_input->>'minimum_available_balance')::numeric;
  v_maximum_redemption := (v_input->>'maximum_redemption_percent')::numeric;
  v_reference_rate := (v_input->>'reference_reward_rate_percent')::numeric;
  if v_expiry_days > 3650 or v_monthly_budget > 999999999999
     or v_maximum_reward > 999999999999 or v_minimum_available_balance > 999999999999
     or v_maximum_redemption > 100 or v_reference_rate > 100 then
    raise exception 'LOYALTY_POLICY_VALUE_OUT_OF_RANGE' using errcode = 'P0001';
  end if;
  for v_idx in 0..2 loop
    v_tier := v_input->'margin_tiers'->v_idx;
    if jsonb_typeof(v_tier) <> 'object'
       or not coalesce((v_tier->>'minimum_margin_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false)
       or not coalesce((v_tier->>'reward_rate_percent') ~ '^[0-9]{1,3}([.][0-9]{1,4})?$', false) then
      raise exception 'LOYALTY_POLICY_TIER_INVALID' using errcode = 'P0001';
    end if;
    v_margin := (v_tier->>'minimum_margin_percent')::numeric;
    v_rate := (v_tier->>'reward_rate_percent')::numeric;
    if v_margin <= v_last_margin or v_margin > 100 or v_rate > 100 then
      raise exception 'LOYALTY_POLICY_TIER_INVALID' using errcode = 'P0001';
    end if;
    v_last_margin := v_margin;
  end loop;
  foreach v_idx in array array[1, 2, 3] loop
    if jsonb_typeof(v_input->(case v_idx when 1 then 'excluded_product_ids' when 2 then 'excluded_category_ids' else 'excluded_laboratory_ids' end)) <> 'array'
       or jsonb_array_length(v_input->(case v_idx when 1 then 'excluded_product_ids' when 2 then 'excluded_category_ids' else 'excluded_laboratory_ids' end)) > 500 then
      raise exception 'LOYALTY_POLICY_EXCLUSIONS_INVALID' using errcode = 'P0001';
    end if;
  end loop;
  if exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_product_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) or exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_category_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) or exists (
    select 1
    from jsonb_array_elements(v_input->'excluded_laboratory_ids') x
    where jsonb_typeof(x) <> 'string' or nullif(btrim(x #>> '{}'), '') is null
  ) then
    raise exception 'LOYALTY_POLICY_EXCLUSIONS_INVALID' using errcode = 'P0001';
  end if;

  v_policy := jsonb_build_object(
    'reference_reward_rate_percent', v_reference_rate,
    'margin_tiers', v_input->'margin_tiers',
    'expiry_days', v_expiry_days,
    'minimum_available_balance', v_minimum_available_balance,
    'maximum_redemption_percent', v_maximum_redemption,
    'monthly_budget', v_monthly_budget,
    'maximum_reward_per_sale', v_maximum_reward,
    'issuance_enabled', (v_input->>'issuance_enabled')::boolean,
    'redemption_enabled', (v_input->>'redemption_enabled')::boolean,
    'excluded_product_ids', v_input->'excluded_product_ids',
    'excluded_category_ids', v_input->'excluded_category_ids',
    'excluded_laboratory_ids', v_input->'excluded_laboratory_ids'
  );

  insert into private.pos_loyalty_programs (license_id, program_key, adapter_key, unit_code, status)
  values (v_license_id, 'pharmacy.wallet', 'pharmacy.margin_v1', 'MXN', 'draft')
  on conflict (license_id, program_key) do nothing;
  select * into v_program
  from private.pos_loyalty_programs p
  where p.license_id = v_license_id and p.program_key = 'pharmacy.wallet'
  for update;
  if v_program.current_policy_version <> coalesce(p_expected_version, 0) then
    raise exception 'LOYALTY_POLICY_VERSION_CONFLICT' using errcode = 'P0001';
  end if;
  v_version := v_program.current_policy_version + 1;
  v_actor_key := private.resolve_cash_actor_key(v_context);
  v_device_id := nullif(v_context->>'device_id', '')::uuid;
  insert into private.pos_loyalty_program_policies (
    license_id, program_id, version, policy, created_by_actor_key, created_by_device_id
  ) values (
    v_license_id, v_program.id, v_version, v_policy, v_actor_key, v_device_id
  );
  update private.pos_loyalty_programs
  set current_policy_version = v_version, updated_at = clock_timestamp()
  where license_id = v_license_id and id = v_program.id;
  return jsonb_build_object(
    'success', true, 'program_status', v_program.status, 'policy_version', v_version,
    'program_id', v_program.id, 'unit_code', v_program.unit_code, 'policy', v_policy
  );
end;
$function$;

create or replace function public.pos_loyalty_customer_summary_v1(
  p_license_key text,
  p_device_fingerprint text,
  p_security_token text,
  p_staff_session_token text default null,
  p_customer_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_program private.pos_loyalty_programs;
  v_policy jsonb;
  v_account private.pos_loyalty_accounts;
  v_next_expiry timestamptz;
  v_entries jsonb := '[]'::jsonb;
begin
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  if not (private.has_pos_permission(v_context, 'pos')
      or private.has_pos_permission(v_context, 'reports')) then
    raise exception 'POS_PERMISSION_DENIED:pos' using errcode = 'P0001';
  end if;
  v_license_id := (v_context->>'license_id')::uuid;
  if nullif(btrim(p_customer_id), '') is null
     or not exists (
       select 1 from public.pos_customers c
       where c.license_id = v_license_id and c.id = p_customer_id and c.deleted_at is null
     ) then
    raise exception 'LOYALTY_CUSTOMER_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    return jsonb_build_object('success', true, 'available', false, 'program_status', 'draft',
      'unit_code', 'MXN', 'spendable_balance', 0, 'deficit_balance', 0, 'entries', '[]'::jsonb);
  end if;
  select * into v_program
  from private.pos_loyalty_programs p
  where p.license_id = v_license_id and p.program_key = 'pharmacy.wallet'
  for share;
  if v_program.id is null then
    return jsonb_build_object('success', true, 'available', false, 'program_status', 'draft',
      'unit_code', 'MXN', 'spendable_balance', 0, 'deficit_balance', 0, 'entries', '[]'::jsonb);
  end if;
  select p.policy into v_policy
  from private.pos_loyalty_program_policies p
  where p.license_id = v_license_id and p.program_id = v_program.id
    and p.version = v_program.current_policy_version;
  select * into v_account
  from private.pos_loyalty_accounts a
  where a.license_id = v_license_id and a.program_id = v_program.id and a.customer_id = p_customer_id
  for update;
  if v_account.id is not null then
    perform private.pos_loyalty_expire_account_v1(v_license_id, v_program.id, v_account.id);
    select * into v_account from private.pos_loyalty_accounts a
    where a.license_id = v_license_id and a.id = v_account.id;
    select min(r.expires_at) into v_next_expiry
    from private.pos_loyalty_rights_lots r
    where r.license_id = v_license_id and r.account_id = v_account.id
      and r.available_amount > 0 and r.expires_at > clock_timestamp();
    select coalesce(jsonb_agg(jsonb_build_object(
      'event_type', e.event_type, 'amount', e.amount, 'unit_code', e.unit_code,
      'created_at', e.created_at, 'expires_at', e.expires_at,
      'source_sale_id', e.source_sale_id, 'reference_entry_id', e.reference_entry_id
    ) order by e.created_at desc, e.id desc), '[]'::jsonb)
    into v_entries
    from (
      select * from private.pos_loyalty_entries e
      where e.license_id = v_license_id and e.account_id = v_account.id
      order by e.created_at desc, e.id desc limit 50
    ) e;
  end if;
  return jsonb_build_object(
    'success', true,
    'available', coalesce(v_program.status in ('active', 'suspended'), false),
    'program_status', v_program.status,
    'policy_version', v_program.current_policy_version,
    'unit_code', v_program.unit_code,
    'spendable_balance', coalesce(v_account.spendable_balance, 0),
    'deficit_balance', coalesce(v_account.deficit_balance, 0),
    'next_expiry_at', v_next_expiry,
    'can_redeem', v_program.status in ('active', 'suspended')
      and coalesce((v_policy->>'redemption_enabled')::boolean, false)
      and coalesce(v_account.spendable_balance, 0) >= coalesce((v_policy->>'minimum_available_balance')::numeric, 10),
    'minimum_available_balance', coalesce((v_policy->>'minimum_available_balance')::numeric, 10),
    'maximum_redemption_percent', coalesce((v_policy->>'maximum_redemption_percent')::numeric, 20),
    'entries', v_entries
  );
end;
$function$;

create or replace function private.pos_loyalty_authorize_fin01_request_v1(
  p_context jsonb,
  p_request jsonb,
  p_sync_contract jsonb,
  p_operation_key text,
  p_request_hash text,
  p_operation_type text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_license_id uuid := (p_context->>'license_id')::uuid;
  v_sale jsonb := coalesce(p_request->'sale', '{}'::jsonb);
  v_program private.pos_loyalty_programs;
  v_policy jsonb;
  v_sale_id text;
  v_customer_id text;
  v_wallet_amount numeric(20, 6) := 0;
  v_wallet_count integer := 0;
  v_payment record;
  v_unsupported_context boolean;
begin
  if private.pos_loyalty_request_has_wallet_v1(p_request)
     and not coalesce(p_sync_contract->'capabilities' @> '["loyalty_wallet_v1"]'::jsonb, false) then
    raise exception 'LOYALTY_WALLET_PROTOCOL_REQUIRED' using errcode = 'P0001';
  end if;
  if not coalesce(p_sync_contract->'capabilities' @> '["loyalty_wallet_v1"]'::jsonb, false) then
    return false;
  end if;
  if p_operation_type not in ('sale.cashier', 'sale.cashier_inventory') then
    if private.pos_loyalty_request_has_wallet_v1(p_request) then
      raise exception 'LOYALTY_OPERATION_UNSUPPORTED' using errcode = 'P0001';
    end if;
    return false;
  end if;
  v_sale_id := nullif(btrim(coalesce(v_sale->>'id', v_sale->>'local_sale_id', v_sale->>'localSaleId')), '');
  v_customer_id := nullif(btrim(coalesce(p_request->>'customer_id', v_sale->>'customer_id', v_sale->>'customerId')), '');
  v_unsupported_context :=
    lower(coalesce(v_sale->>'sales_channel', v_sale->>'salesChannel', 'local')) = 'ecommerce'
    or nullif(v_sale->>'ecommerce_order_id', '') is not null
    or nullif(v_sale->>'ecommerce_order_code', '') is not null
    or p_request ? 'restaurant_settlement'
    or lower(coalesce(v_sale->>'order_type', v_sale->>'orderType', v_sale->'metadata'->>'orderType', '')) in ('restaurant', 'table', 'dine_in')
    or v_sale ? 'table_data' or v_sale ? 'tableData'
    or coalesce(v_sale->'metadata', '{}'::jsonb) ? 'table_data'
    or coalesce(v_sale->'metadata', '{}'::jsonb) ? 'tableData'
    or coalesce(v_sale->'metadata', '{}'::jsonb) ? 'restaurant_order_id'
    or coalesce(v_sale->'metadata', '{}'::jsonb) ? 'restaurantOrderId'
    or nullif(v_sale->>'restaurant_order_id', '') is not null
    or nullif(v_sale->>'restaurantOrderId', '') is not null
    or nullif(v_sale->>'layaway_id', '') is not null
    or nullif(v_sale->>'layawayId', '') is not null
    or nullif(v_sale->'metadata'->>'layaway_id', '') is not null
    or nullif(v_sale->'metadata'->>'layawayId', '') is not null
    or v_sale ? 'directPartialInventoryAuthorization'
    or v_sale ? 'direct_partial_inventory_authorization'
    or coalesce(v_sale->'metadata', '{}'::jsonb) ? 'directPartialInventoryAuthorization'
    or coalesce(v_sale->'metadata', '{}'::jsonb) ? 'direct_partial_inventory_authorization'
    or upper(coalesce(v_sale->>'currency', 'MXN')) <> 'MXN'
    or lower(coalesce(v_sale->'metadata'->>'origin', '')) = 'ecommerce';
  if v_unsupported_context then
    if private.pos_loyalty_request_has_wallet_v1(p_request) then
      raise exception 'LOYALTY_OPERATION_UNSUPPORTED' using errcode = 'P0001';
    end if;
    return false;
  end if;
  if v_sale_id is null or v_customer_id is null or nullif(btrim(p_operation_key), '') is null
     or nullif(btrim(p_request_hash), '') is null then
    if private.pos_loyalty_request_has_wallet_v1(p_request) then
      raise exception 'LOYALTY_WALLET_CUSTOMER_REQUIRED' using errcode = 'P0001';
    end if;
    return false;
  end if;
  for v_payment in
    select value as payload
    from jsonb_array_elements(case when jsonb_typeof(p_request->'payments') = 'array' then p_request->'payments' else '[]'::jsonb end)
  loop
    if lower(coalesce(v_payment.payload->>'method', v_payment.payload->>'payment_method', v_payment.payload->>'paymentMethod', '')) = 'loyalty_wallet' then
      v_wallet_count := v_wallet_count + 1;
      begin
        v_wallet_amount := v_wallet_amount + (coalesce(v_payment.payload->>'amount', v_payment.payload->>'total'))::numeric;
      exception when invalid_text_representation or numeric_value_out_of_range then
        raise exception 'LOYALTY_WALLET_AMOUNT_INVALID' using errcode = 'P0001';
      end;
    end if;
  end loop;
  if v_wallet_count > 1 or (v_wallet_count = 1 and v_wallet_amount <= 0) then
    raise exception 'LOYALTY_WALLET_PAYMENT_INVALID' using errcode = 'P0001';
  end if;

  -- FIN01 owns replay and request-hash validation. A completed receipt already
  -- contains its immutable loyalty result, so recovery must not depend on the
  -- program still being active or on the current policy.
  if exists (
    select 1 from public.pos_financial_operations o
    where o.license_id = v_license_id
      and o.idempotency_key = p_operation_key
      and o.operation_type = p_operation_type
      and o.status = 'completed'
  ) then
    return false;
  end if;

  if not private.pos_loyalty_license_eligible_v1(v_license_id) then
    if v_wallet_amount > 0 then raise exception 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED' using errcode = 'P0001'; end if;
    return false;
  end if;
  select * into v_program
  from private.pos_loyalty_programs p
  where p.license_id = v_license_id and p.program_key = 'pharmacy.wallet'
  for share;
  if v_program.id is null or v_program.status not in ('active', 'suspended') then
    if v_wallet_amount > 0 then raise exception 'LOYALTY_PROGRAM_NOT_ACTIVE' using errcode = 'P0001'; end if;
    return false;
  end if;
  select p.policy into v_policy
  from private.pos_loyalty_program_policies p
  where p.license_id = v_license_id and p.program_id = v_program.id
    and p.version = v_program.current_policy_version;
  if v_policy is null or v_customer_id is null then
    if v_wallet_amount > 0 then raise exception 'LOYALTY_WALLET_CUSTOMER_REQUIRED' using errcode = 'P0001'; end if;
    return false;
  end if;
  if v_wallet_amount > 0 and not coalesce((v_policy->>'redemption_enabled')::boolean, false) then
    raise exception 'LOYALTY_REDEMPTION_DISABLED' using errcode = 'P0001';
  end if;
  insert into private.pos_loyalty_fin01_authorizations (
    transaction_id, license_id, operation_key, request_hash, operation_type,
    sale_id, customer_id, wallet_amount
  ) values (
    txid_current(), v_license_id, p_operation_key, p_request_hash, p_operation_type,
    v_sale_id, v_customer_id, v_wallet_amount
  ) on conflict (transaction_id, license_id, sale_id) do nothing;
  if not exists (
    select 1 from private.pos_loyalty_fin01_authorizations a
    where a.transaction_id = txid_current() and a.license_id = v_license_id
      and a.sale_id = v_sale_id and a.operation_key = p_operation_key
      and a.request_hash = p_request_hash and a.wallet_amount = v_wallet_amount
      and a.customer_id = v_customer_id and a.operation_type = p_operation_type
  ) then
    raise exception 'LOYALTY_FINANCIAL_AUTHORIZATION_CONFLICT' using errcode = 'P0001';
  end if;
  return true;
end;
$function$;

create or replace function private.pos_loyalty_process_financial_sale_v1(
  p_license_id uuid,
  p_sale_id text,
  p_operation_key text,
  p_request_hash text,
  p_operation_type text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_marker private.pos_loyalty_fin01_authorizations;
  v_program private.pos_loyalty_programs;
  v_account private.pos_loyalty_accounts;
  v_sale public.pos_sales;
  v_policy jsonb;
  v_entry_id uuid;
  v_lot record;
  v_line record;
  v_tier jsonb;
  v_wallet_amount numeric(20, 6) := 0;
  v_external_amount numeric(20, 6) := 0;
  v_eligible_amount numeric(20, 6) := 0;
  v_expected_reward numeric(20, 6) := 0;
  v_reward numeric(20, 6) := 0;
  v_available numeric(20, 6) := 0;
  v_remaining numeric(20, 6) := 0;
  v_take numeric(20, 6) := 0;
  v_deficit_recovery numeric(20, 6) := 0;
  v_lot_grant numeric(20, 6) := 0;
  v_margin_percent numeric(20, 6);
  v_reward_rate numeric(20, 6);
  v_wallet_limit numeric(20, 6);
  v_budget_remaining numeric(20, 6);
  v_period_start date;
  v_program_can_redeem boolean;
  v_program_can_earn boolean;
  v_reward_expires_at timestamptz;
begin
  select * into v_marker
  from private.pos_loyalty_fin01_authorizations a
  where a.transaction_id = txid_current()
    and a.license_id = p_license_id
    and a.sale_id = p_sale_id
    and a.operation_key = p_operation_key
    and a.request_hash = p_request_hash
    and a.operation_type = p_operation_type
  for update;
  if v_marker.sale_id is null then
    return jsonb_build_object('status', 'not_applicable');
  end if;
  if not exists (
    select 1 from public.pos_financial_operations o
    where o.license_id = p_license_id
      and o.idempotency_key = p_operation_key
      and o.request_hash = p_request_hash
      and o.operation_type = p_operation_type
      and o.status = 'processing'
  ) then
    raise exception 'LOYALTY_FINANCIAL_OPERATION_UNVERIFIED' using errcode = 'P0001';
  end if;
  select * into v_sale
  from public.pos_sales s
  where s.license_id = p_license_id and s.id = p_sale_id
  for update;
  if v_sale.id is null or v_sale.origin <> 'cloud' or v_sale.source_mode <> 'cloud_committed'
     or v_sale.status <> 'closed' or v_sale.sales_channel = 'ecommerce'
     or v_sale.ecommerce_order_id is not null or v_sale.layaway_id is not null
     or upper(coalesce(v_sale.currency, '')) <> 'MXN'
     or v_sale.customer_id is distinct from v_marker.customer_id
     or v_sale.cancelled_at is not null then
    raise exception 'LOYALTY_SALE_CONTEXT_UNSUPPORTED' using errcode = 'P0001';
  end if;
  if not private.pos_loyalty_license_eligible_v1(p_license_id) then
    if v_marker.wallet_amount > 0 then raise exception 'LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED' using errcode = 'P0001'; end if;
    return jsonb_build_object('status', 'not_eligible');
  end if;
  select * into v_program
  from private.pos_loyalty_programs p
  where p.license_id = p_license_id and p.program_key = 'pharmacy.wallet'
  for share;
  if v_program.id is null or v_program.status not in ('active', 'suspended') then
    if v_marker.wallet_amount > 0 then raise exception 'LOYALTY_PROGRAM_NOT_ACTIVE' using errcode = 'P0001'; end if;
    return jsonb_build_object('status', 'program_inactive');
  end if;
  select p.policy into v_policy
  from private.pos_loyalty_program_policies p
  where p.license_id = p_license_id and p.program_id = v_program.id
    and p.version = v_program.current_policy_version;
  if v_policy is null then raise exception 'LOYALTY_POLICY_UNAVAILABLE' using errcode = 'P0001'; end if;

  select coalesce(sum(p.amount) filter (where p.method = 'loyalty_wallet'), 0),
         coalesce(sum(p.amount) filter (where p.method in ('cash', 'card', 'transfer')), 0)
  into v_wallet_amount, v_external_amount
  from public.pos_sale_payments p
  where p.license_id = p_license_id and p.sale_id = p_sale_id;
  if v_wallet_amount <> v_marker.wallet_amount
     or abs(v_wallet_amount + v_external_amount - v_sale.total) > 0.005 then
    raise exception 'LOYALTY_PAYMENT_RECONCILIATION_FAILED' using errcode = 'P0001';
  end if;
  select coalesce(sum(l.eligible_amount), 0) into v_eligible_amount
  from private.pos_loyalty_sale_lines_v1(p_license_id, p_sale_id, v_policy) l
  where l.eligible;

  v_program_can_redeem := v_program.status in ('active', 'suspended')
    and coalesce((v_policy->>'redemption_enabled')::boolean, false);
  v_program_can_earn := v_program.status = 'active'
    and coalesce((v_policy->>'issuance_enabled')::boolean, false);

  if v_marker.wallet_amount > 0 and not v_program_can_redeem then
    raise exception 'LOYALTY_REDEMPTION_DISABLED' using errcode = 'P0001';
  end if;
  if v_marker.wallet_amount > 0 and
     v_marker.wallet_amount > round(v_eligible_amount * (v_policy->>'maximum_redemption_percent')::numeric / 100, 2) then
    raise exception 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED' using errcode = 'P0001';
  end if;

  insert into private.pos_loyalty_accounts (license_id, program_id, customer_id, unit_code)
  values (p_license_id, v_program.id, v_marker.customer_id, v_program.unit_code)
  on conflict (license_id, program_id, customer_id) do nothing;
  select * into v_account
  from private.pos_loyalty_accounts a
  where a.license_id = p_license_id and a.program_id = v_program.id
    and a.customer_id = v_marker.customer_id
  for update;
  if v_account.id is null or v_account.status <> 'active' then
    if v_marker.wallet_amount > 0 then raise exception 'LOYALTY_ACCOUNT_UNAVAILABLE' using errcode = 'P0001'; end if;
    return jsonb_build_object('status', 'account_unavailable');
  end if;
  perform private.pos_loyalty_expire_account_v1(p_license_id, v_program.id, v_account.id);
  select * into v_account from private.pos_loyalty_accounts a
  where a.license_id = p_license_id and a.id = v_account.id;

  if v_marker.wallet_amount > 0 then
    if v_account.spendable_balance < coalesce((v_policy->>'minimum_available_balance')::numeric, 10) then
      raise exception 'LOYALTY_BALANCE_BELOW_MINIMUM_AVAILABLE' using errcode = 'P0001';
    end if;
    if v_account.spendable_balance < v_marker.wallet_amount then
      raise exception 'LOYALTY_BALANCE_INSUFFICIENT' using errcode = 'P0001';
    end if;
    insert into private.pos_loyalty_entries (
      license_id, program_id, account_id, policy_version, event_type, unit_code,
      amount, idempotency_key, operation_key, request_hash, source_sale_id,
      metadata
    ) values (
      p_license_id, v_program.id, v_account.id, v_program.current_policy_version,
      'redeem', v_program.unit_code, v_marker.wallet_amount,
      'fin01:' || p_operation_key || ':redeem', p_operation_key, p_request_hash,
      p_sale_id, jsonb_build_object('sale_total', v_sale.total, 'external_payment_amount', v_external_amount)
    ) returning id into v_entry_id;
    v_remaining := v_marker.wallet_amount;
    for v_lot in
      select r.*
      from private.pos_loyalty_rights_lots r
      where r.license_id = p_license_id and r.program_id = v_program.id
        and r.account_id = v_account.id and r.available_amount > 0
        and (r.expires_at is null or r.expires_at > clock_timestamp())
      order by r.expires_at nulls last, r.created_at, r.id
      for update
    loop
      exit when v_remaining <= 0;
      v_take := least(v_remaining, v_lot.available_amount);
      update private.pos_loyalty_rights_lots
      set available_amount = available_amount - v_take,
          spent_amount = spent_amount + v_take
      where license_id = p_license_id and id = v_lot.id;
      insert into private.pos_loyalty_redemption_allocations (
        license_id, program_id, account_id, redemption_entry_id, rights_lot_id, amount
      ) values (p_license_id, v_program.id, v_account.id, v_entry_id, v_lot.id, v_take);
      v_remaining := v_remaining - v_take;
    end loop;
    if v_remaining > 0 then
      raise exception 'LOYALTY_BALANCE_RECONCILIATION_FAILED' using errcode = 'P0001';
    end if;
    update private.pos_loyalty_accounts
    set spendable_balance = spendable_balance - v_marker.wallet_amount,
        updated_at = clock_timestamp()
    where license_id = p_license_id and id = v_account.id;
  end if;

  if v_program_can_earn and v_external_amount > 0 and v_sale.total > 0 then
    for v_line in
      select * from private.pos_loyalty_sale_lines_v1(p_license_id, p_sale_id, v_policy)
      where eligible
    loop
      if v_line.eligible_amount <= 0 or v_line.verified_cost is null then continue; end if;
      v_margin_percent := (v_line.eligible_amount - v_line.verified_cost) / v_line.eligible_amount * 100;
      v_reward_rate := 0;
      for v_tier in
        select value from jsonb_array_elements(v_policy->'margin_tiers')
        order by (value->>'minimum_margin_percent')::numeric
      loop
        if v_margin_percent >= (v_tier->>'minimum_margin_percent')::numeric then
          v_reward_rate := (v_tier->>'reward_rate_percent')::numeric;
        else
          exit;
        end if;
      end loop;
      if v_reward_rate > 0 then
        v_expected_reward := v_expected_reward + round(
          v_line.eligible_amount * v_external_amount / v_sale.total * v_reward_rate / 100, 2
        );
      end if;
    end loop;
    v_expected_reward := least(v_expected_reward, (v_policy->>'maximum_reward_per_sale')::numeric);
    if v_expected_reward > 0 and (v_policy->>'monthly_budget')::numeric > 0 then
      v_period_start := date_trunc('month', clock_timestamp())::date;
      insert into private.pos_loyalty_period_budgets (
        license_id, program_id, period_start, policy_version, budget_limit
      ) values (
        p_license_id, v_program.id, v_period_start, v_program.current_policy_version,
        (v_policy->>'monthly_budget')::numeric
      ) on conflict (license_id, program_id, period_start) do update
      set budget_limit = greatest(excluded.budget_limit, private.pos_loyalty_period_budgets.used_amount),
          policy_version = excluded.policy_version,
          updated_at = clock_timestamp();
      select greatest(budget_limit - used_amount, 0) into v_budget_remaining
      from private.pos_loyalty_period_budgets b
      where b.license_id = p_license_id and b.program_id = v_program.id
        and b.period_start = v_period_start
      for update;
      v_reward := trunc(least(v_expected_reward, coalesce(v_budget_remaining, 0)), 2);
    end if;
    if v_reward > 0 then
      v_reward_expires_at := clock_timestamp() + make_interval(days => (v_policy->>'expiry_days')::integer);
      insert into private.pos_loyalty_entries (
        license_id, program_id, account_id, policy_version, event_type, unit_code,
        amount, idempotency_key, operation_key, request_hash, source_sale_id,
        expires_at, metadata
      ) values (
        p_license_id, v_program.id, v_account.id, v_program.current_policy_version,
        'earn', v_program.unit_code, v_reward,
        'fin01:' || p_operation_key || ':earn', p_operation_key, p_request_hash,
        p_sale_id, v_reward_expires_at,
        jsonb_build_object('externally_paid_amount', v_external_amount,
          'eligible_amount', v_eligible_amount, 'reference_reward_rate_percent', v_policy->'reference_reward_rate_percent')
      ) returning id into v_entry_id;
      v_deficit_recovery := least(v_reward, v_account.deficit_balance);
      v_lot_grant := v_reward - v_deficit_recovery;
      if v_deficit_recovery > 0 then
        insert into private.pos_loyalty_entries (
          license_id, program_id, account_id, policy_version, event_type, unit_code,
          amount, idempotency_key, operation_key, request_hash, source_sale_id,
          reference_entry_id, metadata
        ) values (
          p_license_id, v_program.id, v_account.id, v_program.current_policy_version,
          'deficit_recovery', v_program.unit_code, v_deficit_recovery,
          'fin01:' || p_operation_key || ':deficit-recovery', p_operation_key, p_request_hash,
          p_sale_id, v_entry_id, '{}'::jsonb
        );
      end if;
      if v_lot_grant > 0 then
        insert into private.pos_loyalty_rights_lots (
          license_id, program_id, account_id, source_entry_id, unit_code,
          granted_amount, available_amount, expires_at
        ) values (
          p_license_id, v_program.id, v_account.id, v_entry_id, v_program.unit_code,
          v_lot_grant, v_lot_grant,
          v_reward_expires_at
        );
      end if;
      update private.pos_loyalty_accounts
      set spendable_balance = spendable_balance + v_lot_grant,
          deficit_balance = deficit_balance - v_deficit_recovery,
          updated_at = clock_timestamp()
      where license_id = p_license_id and id = v_account.id;
      update private.pos_loyalty_period_budgets
      set used_amount = used_amount + v_reward, updated_at = clock_timestamp()
      where license_id = p_license_id and program_id = v_program.id and period_start = v_period_start;
    end if;
  end if;

  return jsonb_build_object(
    'status', 'processed', 'unit_code', v_program.unit_code,
    'redeemed_amount', v_wallet_amount, 'external_payment_amount', v_external_amount,
    'eligible_amount', v_eligible_amount, 'earned_amount', v_reward,
    'spendable_balance', (select a.spendable_balance from private.pos_loyalty_accounts a where a.license_id = p_license_id and a.id = v_account.id),
    'deficit_balance', (select a.deficit_balance from private.pos_loyalty_accounts a where a.license_id = p_license_id and a.id = v_account.id),
    'policy_version', v_program.current_policy_version
  );
end;
$function$;

create or replace function private.pos_loyalty_reverse_cancelled_sale_v1(
  p_license_id uuid,
  p_sale_id text,
  p_cancellation_id text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_account private.pos_loyalty_accounts;
  v_earn private.pos_loyalty_entries;
  v_redeem private.pos_loyalty_entries;
  v_restitution_entry_id uuid;
  v_lot private.pos_loyalty_rights_lots;
  v_allocation private.pos_loyalty_redemption_allocations;
  v_available numeric(20, 6);
  v_spent numeric(20, 6);
  v_recovered numeric(20, 6);
  v_restored numeric(20, 6);
  v_remaining numeric(20, 6);
  v_recovery numeric(20, 6);
  v_inserted integer;
  v_cause text;
begin
  if not exists (
    select 1 from public.pos_sales s
    where s.license_id = p_license_id and s.id = p_sale_id
      and s.origin = 'cloud' and s.source_mode = 'cloud_committed'
      and s.cancelled_at is not null
  ) then
    return;
  end if;
  for v_account in
    select distinct a.*
    from private.pos_loyalty_accounts a
    join private.pos_loyalty_entries e on e.license_id = a.license_id and e.account_id = a.id
    where e.license_id = p_license_id and e.source_sale_id = p_sale_id
    order by a.id
  loop
    select * into v_account
    from private.pos_loyalty_accounts a
    where a.license_id = p_license_id and a.id = v_account.id
    for update;
    v_cause := coalesce(nullif(btrim(p_cancellation_id), ''), p_sale_id);

    for v_earn in
      select e.* from private.pos_loyalty_entries e
      where e.license_id = p_license_id and e.account_id = v_account.id
        and e.source_sale_id = p_sale_id and e.event_type = 'earn'
      order by e.id
    loop
      select coalesce(sum(e.amount), 0) into v_recovered
      from private.pos_loyalty_entries e
      where e.license_id = p_license_id and e.account_id = v_account.id
        and e.reference_entry_id = v_earn.id and e.event_type = 'deficit_recovery';
      select * into v_lot
      from private.pos_loyalty_rights_lots r
      where r.license_id = p_license_id and r.source_entry_id = v_earn.id
      for update;
      v_available := coalesce(v_lot.available_amount, 0);
      v_spent := coalesce(v_lot.spent_amount, 0);
      insert into private.pos_loyalty_entries (
        license_id, program_id, account_id, policy_version, event_type, unit_code,
        amount, idempotency_key, source_sale_id, reference_entry_id,
        metadata
      ) values (
        p_license_id, v_earn.program_id, v_account.id, v_earn.policy_version,
        'issuance_reversal', v_earn.unit_code, v_earn.amount,
        'cancel:earn:' || v_earn.id::text, p_sale_id, v_earn.id,
        jsonb_build_object('cancellation_id', v_cause,
          'unspent_removed', v_available, 'spent_deficit', v_spent,
          'previous_deficit_recovery_reversed', v_recovered,
          'expired_rights_not_reopened', coalesce(v_lot.expired_amount, 0))
      ) on conflict (license_id, idempotency_key) do nothing;
      get diagnostics v_inserted = row_count;
      if v_inserted > 0 then
        if v_lot.id is not null then
          update private.pos_loyalty_rights_lots
          set available_amount = 0,
              spent_amount = 0,
              reversed_amount = reversed_amount + v_available + v_spent
          where license_id = p_license_id and id = v_lot.id;
        end if;
        if v_spent > 0 then
          insert into private.pos_loyalty_entries (
            license_id, program_id, account_id, policy_version, event_type, unit_code,
            amount, idempotency_key, source_sale_id, reference_entry_id, metadata
          ) values (
            p_license_id, v_earn.program_id, v_account.id, v_earn.policy_version,
            'deficit', v_earn.unit_code, v_spent,
            'cancel:earn-deficit:' || v_earn.id::text, p_sale_id, v_earn.id,
            jsonb_build_object('cancellation_id', v_cause)
          );
        end if;
        if v_recovered > 0 then
          insert into private.pos_loyalty_entries (
            license_id, program_id, account_id, policy_version, event_type, unit_code,
            amount, idempotency_key, source_sale_id, reference_entry_id, metadata
          ) values (
            p_license_id, v_earn.program_id, v_account.id, v_earn.policy_version,
            'deficit_reversal', v_earn.unit_code, v_recovered,
            'cancel:earn-recovered-deficit:' || v_earn.id::text, p_sale_id, v_earn.id,
            jsonb_build_object('cancellation_id', v_cause)
          );
        end if;
        update private.pos_loyalty_accounts
        set spendable_balance = spendable_balance - v_available,
            deficit_balance = deficit_balance + v_spent + v_recovered,
            updated_at = clock_timestamp()
        where license_id = p_license_id and id = v_account.id;
      v_account.spendable_balance := v_account.spendable_balance - v_available;
      v_account.deficit_balance := v_account.deficit_balance + v_spent + v_recovered;
      end if;
    end loop;

    for v_redeem in
      select e.* from private.pos_loyalty_entries e
      where e.license_id = p_license_id and e.account_id = v_account.id
        and e.source_sale_id = p_sale_id and e.event_type = 'redeem'
      order by e.id
    loop
      select coalesce(sum(a.amount - a.restored_amount), 0) into v_restored
      from private.pos_loyalty_redemption_allocations a
      where a.license_id = p_license_id and a.redemption_entry_id = v_redeem.id;
      if v_restored <= 0 then continue; end if;

      for v_allocation in
        select a.* from private.pos_loyalty_redemption_allocations a
        where a.license_id = p_license_id and a.redemption_entry_id = v_redeem.id
          and a.restored_amount < a.amount
        order by a.id
        for update
      loop
        v_remaining := v_allocation.amount - v_allocation.restored_amount;
        select * into v_lot
        from private.pos_loyalty_rights_lots r
        where r.license_id = p_license_id and r.id = v_allocation.rights_lot_id
        for update;
        if v_lot.id is null then
          raise exception 'LOYALTY_RESTITUTION_RIGHTS_MISSING' using errcode = 'P0001';
        end if;
        insert into private.pos_loyalty_entries (
          license_id, program_id, account_id, policy_version, event_type, unit_code,
          amount, idempotency_key, source_sale_id, reference_entry_id, metadata
        ) values (
          p_license_id, v_redeem.program_id, v_account.id, v_redeem.policy_version,
          'redemption_restitution', v_redeem.unit_code, v_remaining,
          'cancel:redeem:' || v_redeem.id::text || ':' || v_allocation.id::text,
          p_sale_id, v_redeem.id,
          jsonb_build_object('cancellation_id', v_cause, 'rights_lot_id', v_lot.id)
        ) on conflict (license_id, idempotency_key) do nothing
        returning id into v_restitution_entry_id;
        get diagnostics v_inserted = row_count;
        if v_inserted = 0 then continue; end if;

        v_recovery := least(v_remaining, v_account.deficit_balance);
        if v_recovery > 0 then
          insert into private.pos_loyalty_entries (
            license_id, program_id, account_id, policy_version, event_type, unit_code,
            amount, idempotency_key, source_sale_id, reference_entry_id, metadata
          ) values (
            p_license_id, v_redeem.program_id, v_account.id, v_redeem.policy_version,
            'deficit_recovery', v_redeem.unit_code, v_recovery,
            'cancel:redeem-deficit:' || v_allocation.id::text, p_sale_id, v_redeem.id,
            jsonb_build_object('rights_lot_id', v_lot.id, 'cancellation_id', v_cause)
          );
          if v_lot.reversed_amount > 0 then
            -- The source earning was already canceled; do not reopen its rights.
            null;
          else
            update private.pos_loyalty_rights_lots
            set spent_amount = spent_amount - v_recovery,
                reversed_amount = reversed_amount + v_recovery
            where license_id = p_license_id and id = v_lot.id;
          end if;
          update private.pos_loyalty_accounts
          set deficit_balance = deficit_balance - v_recovery,
              updated_at = clock_timestamp()
          where license_id = p_license_id and id = v_account.id;
          v_account.deficit_balance := v_account.deficit_balance - v_recovery;
          v_remaining := v_remaining - v_recovery;
        end if;

        if v_remaining > 0 and v_lot.reversed_amount = 0 then
          if v_lot.expires_at is not null and v_lot.expires_at <= clock_timestamp() then
            update private.pos_loyalty_rights_lots
            set spent_amount = spent_amount - v_remaining,
                expired_amount = expired_amount + v_remaining
            where license_id = p_license_id and id = v_lot.id;
            insert into private.pos_loyalty_entries (
              license_id, program_id, account_id, policy_version, event_type, unit_code,
              amount, idempotency_key, source_sale_id, reference_entry_id, metadata
            ) values (
              p_license_id, v_redeem.program_id, v_account.id, v_redeem.policy_version,
              'restitution_expired', v_redeem.unit_code, v_remaining,
              'cancel:redeem-expired:' || v_allocation.id::text, p_sale_id, v_redeem.id,
              jsonb_build_object('rights_lot_id', v_lot.id, 'original_expiry', v_lot.expires_at)
            );
          else
            update private.pos_loyalty_rights_lots
            set spent_amount = spent_amount - v_remaining,
                available_amount = available_amount + v_remaining
            where license_id = p_license_id and id = v_lot.id;
            update private.pos_loyalty_accounts
            set spendable_balance = spendable_balance + v_remaining,
                updated_at = clock_timestamp()
            where license_id = p_license_id and id = v_account.id;
          end if;
        elsif v_remaining > 0 then
          if v_lot.expires_at is not null and v_lot.expires_at <= clock_timestamp() then
            insert into private.pos_loyalty_entries (
              license_id, program_id, account_id, policy_version, event_type, unit_code,
              amount, idempotency_key, source_sale_id, reference_entry_id, metadata
            ) values (
              p_license_id, v_redeem.program_id, v_account.id, v_redeem.policy_version,
              'restitution_expired', v_redeem.unit_code, v_remaining,
              'cancel:redeem-reversed-expired:' || v_allocation.id::text,
              p_sale_id, v_redeem.id,
              jsonb_build_object('rights_lot_id', v_lot.id, 'original_expiry', v_lot.expires_at)
            );
          else
            insert into private.pos_loyalty_rights_lots (
              license_id, program_id, account_id, source_entry_id, unit_code,
              granted_amount, available_amount, expires_at
            ) values (
              p_license_id, v_redeem.program_id, v_account.id, v_restitution_entry_id,
              v_redeem.unit_code, v_remaining, v_remaining, v_lot.expires_at
            );
            update private.pos_loyalty_accounts
            set spendable_balance = spendable_balance + v_remaining,
                updated_at = clock_timestamp()
            where license_id = p_license_id and id = v_account.id;
            v_account.spendable_balance := v_account.spendable_balance + v_remaining;
          end if;
        end if;
        update private.pos_loyalty_redemption_allocations
        set restored_amount = amount
        where license_id = p_license_id and id = v_allocation.id;
      end loop;
    end loop;
  end loop;
end;
$function$;

create or replace function private.pos_loyalty_on_sale_cancel_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if old.cancelled_at is null and new.cancelled_at is not null
     and new.origin = 'cloud' and new.source_mode = 'cloud_committed' then
    perform private.pos_loyalty_reverse_cancelled_sale_v1(
      new.license_id, new.id, new.cancellation_id
    );
  end if;
  return new;
end;
$function$;

drop trigger if exists pos_loyalty_reverse_cancelled_cloud_sale_v1 on public.pos_sales;
create trigger pos_loyalty_reverse_cancelled_cloud_sale_v1
after update of cancelled_at on public.pos_sales
for each row
when (old.cancelled_at is null and new.cancelled_at is not null)
execute function private.pos_loyalty_on_sale_cancel_v1();

-- Patch only the exact active FIN01/cashier definitions verified at the base.
-- These replacements preserve signatures, owners, ACLs and all non-wallet branches.
do $patch_discovery$
declare
  v_target regprocedure := 'public.pos_fin01_sync_contract_v1(text,text,text,text,integer,text[])'::regprocedure;
  v_definition text := pg_get_functiondef(v_target);
  v_anchor text := $anchor$    'financial_operation_result_v1'
  );$anchor$;
  v_replacement text := $replacement$    'financial_operation_result_v1',
    'loyalty_wallet_v1'
  );$replacement$;
begin
  if md5(replace(v_definition, chr(13), '')) <> 'a4f36fd0bc1e6cdb1baa134a4782127e'
     or cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_FIN01_DISCOVERY_DEFINITION_CHANGED';
  end if;
  perform set_config('lock_timeout', '5s', true);
  execute replace(v_definition, v_anchor, v_replacement);
end;
$patch_discovery$;

do $patch_v2_wrapper$
declare
  v_target regprocedure := 'public.pos_execute_financial_operation_v2(text,text,text,text,text,text,text,jsonb,jsonb)'::regprocedure;
  v_definition text := pg_get_functiondef(v_target);
  v_anchor text;
begin
  if md5(replace(v_definition, chr(13), '')) <> '2a82b211dcc758b892a48b6a0627ecaa' then
    raise exception 'LOY_FOUNDATION_FIN01_V2_WRAPPER_DEFINITION_CHANGED';
  end if;
  v_anchor := $anchor$  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_FIN01_V2_CONTEXT_ANCHOR_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, v_anchor || $addition$
  perform private.pos_loyalty_authorize_fin01_request_v1(
    v_context, coalesce(p_request, '{}'::jsonb), p_sync_contract,
    p_idempotency_key, p_request_hash, p_operation_type
  );
$addition$);
  v_anchor := $anchor$  v_payload := private.pos_execute_financial_operation_core_v2(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
    p_idempotency_key, p_request_hash, p_operation_type, coalesce(p_request, '{}'::jsonb)
  );
$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_FIN01_V2_DISPATCH_ANCHOR_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, v_anchor || $addition$
  delete from private.pos_loyalty_fin01_authorizations a
  where a.transaction_id = txid_current()
    and a.license_id = v_license_id
    and a.operation_key = p_idempotency_key
    and a.request_hash = p_request_hash;
$addition$);
  perform set_config('lock_timeout', '5s', true);
  execute v_definition;
end;
$patch_v2_wrapper$;

do $patch_financial_core$
declare
  v_target regprocedure := 'private.pos_execute_financial_operation_core_v2(text,text,text,text,text,text,text,jsonb)'::regprocedure;
  v_definition text := pg_get_functiondef(v_target);
  v_anchor text;
begin
  if md5(replace(v_definition, chr(13), '')) <> '4fbafa5c44faa5544e316abe3362e23d' then
    raise exception 'LOY_FOUNDATION_FIN01_CORE_DEFINITION_CHANGED';
  end if;
  v_anchor := '  v_response jsonb;' || chr(10);
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_FIN01_CORE_DECLARATION_ANCHOR_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, v_anchor ||
    '  v_loyalty_sale_id text;' || chr(10) || '  v_loyalty_result jsonb;' || chr(10));
  v_anchor := $anchor$  v_response := private.public_financial_response_v1(
$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_FIN01_CORE_RESPONSE_ANCHOR_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $addition$  if exists (
    select 1 from private.pos_loyalty_fin01_authorizations a
    where a.transaction_id = txid_current()
      and a.license_id = v_license_id
      and a.operation_key = p_idempotency_key
      and a.request_hash = p_request_hash
  ) then
    v_loyalty_sale_id := nullif(btrim(coalesce(
      v_response #>> '{sale,id}',
      v_response #>> '{sale,local_sale_id}',
      v_response->>'sale_id'
    )), '');
    if v_loyalty_sale_id is null then
      raise exception 'LOYALTY_SALE_RESPONSE_INVALID' using errcode = 'P0001';
    end if;
    v_loyalty_result := private.pos_loyalty_process_financial_sale_v1(
      v_license_id, v_loyalty_sale_id, p_idempotency_key, p_request_hash, p_operation_type
    );
    v_response := v_response || jsonb_build_object('loyalty', v_loyalty_result);
  end if;

  v_response := private.public_financial_response_v1(
$addition$);
  perform set_config('lock_timeout', '5s', true);
  execute v_definition;
end;
$patch_financial_core$;

do $patch_sale_authorizer$
declare
  v_target regprocedure := 'private.r2b_authorize_sale_financial_request_v1(text,text,text,text,text,jsonb,jsonb,jsonb,text,text,text)'::regprocedure;
  v_definition text := pg_get_functiondef(v_target);
  v_anchor text;
begin
  -- Production and the disposable PR338 fixture reach the same inspected
  -- authorization structure through different, verified migration histories.
  if md5(replace(v_definition, chr(13), '')) not in (
    'ac04a6da6ce3cca64eedb5fa8522a190',
    '2214cc204c85294d8e256d2560fdb456'
  ) then
    raise exception 'LOY_FOUNDATION_SALE_AUTHORIZER_DEFINITION_CHANGED';
  end if;
  v_anchor := '  v_non_cash_sum numeric := 0;' || chr(10);
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_SALE_AUTHORIZER_DECLARATION_ANCHOR_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, v_anchor || '  v_wallet_sum numeric := 0;' || chr(10));

  v_anchor := $anchor$    if v_method not in ('cash', 'card', 'transfer') then
      raise exception 'SALE_PAYMENT_METHOD_NOT_ALLOWED' using errcode = 'P0001';
    end if;$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_SALE_AUTHORIZER_PAYMENT_ALLOWLIST_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$    if v_method not in ('cash', 'card', 'transfer', 'loyalty_wallet')
       or (v_method = 'loyalty_wallet' and (
         p_operation_type not in ('sale.cashier', 'sale.cashier_inventory')
         or not private.pos_loyalty_fin01_authorized_v1(v_license_id, v_sale_id, null)
       )) then
      raise exception 'SALE_PAYMENT_METHOD_NOT_ALLOWED' using errcode = 'P0001';
    end if;$replacement$);

  v_anchor := $anchor$    if v_method = 'cash' then
      if abs(v_payment_change - greatest(v_received_amount - v_payment_amount, 0)) > 0.005 then
        raise exception 'SALE_PAYMENT_ARITHMETIC_MISMATCH' using errcode = 'P0001';
      end if;
      v_cash_sum := v_cash_sum + v_payment_amount;
    else
      if abs(v_payment_change) > 0.005 or abs(v_received_amount - v_payment_amount) > 0.005 then
        raise exception 'SALE_PAYMENT_ARITHMETIC_MISMATCH' using errcode = 'P0001';
      end if;
      v_non_cash_sum := v_non_cash_sum + v_payment_amount;
    end if;$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_SALE_AUTHORIZER_PAYMENT_SUM_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$    if v_method = 'cash' then
      if abs(v_payment_change - greatest(v_received_amount - v_payment_amount, 0)) > 0.005 then
        raise exception 'SALE_PAYMENT_ARITHMETIC_MISMATCH' using errcode = 'P0001';
      end if;
      v_cash_sum := v_cash_sum + v_payment_amount;
    elsif v_method = 'loyalty_wallet' then
      if abs(v_payment_change) > 0.005 or abs(v_received_amount - v_payment_amount) > 0.005 then
        raise exception 'SALE_PAYMENT_ARITHMETIC_MISMATCH' using errcode = 'P0001';
      end if;
      v_wallet_sum := v_wallet_sum + v_payment_amount;
    else
      if abs(v_payment_change) > 0.005 or abs(v_received_amount - v_payment_amount) > 0.005 then
        raise exception 'SALE_PAYMENT_ARITHMETIC_MISMATCH' using errcode = 'P0001';
      end if;
      v_non_cash_sum := v_non_cash_sum + v_payment_amount;
    end if;$replacement$);

  v_anchor := $anchor$  if p_operation_type = 'sale.credit' then
    if v_payment_sum > v_total + 0.005 then$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_SALE_AUTHORIZER_SUM_ANCHOR_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $addition$  if v_wallet_sum > 0
     and not private.pos_loyalty_fin01_authorized_v1(v_license_id, v_sale_id, v_wallet_sum) then
    raise exception 'LOYALTY_PAYMENT_NOT_AUTHORIZED' using errcode = 'P0001';
  end if;

  if p_operation_type = 'sale.credit' then
    if v_payment_sum > v_total + 0.005 then$addition$);

  v_anchor := $anchor$    if v_method not in ('cash', 'card', 'transfer', 'mixed') then
      raise exception 'SALE_PAYMENT_METHOD_NOT_ALLOWED' using errcode = 'P0001';$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_SALE_AUTHORIZER_METHOD_SUMMARY_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$    if v_method not in ('cash', 'card', 'transfer', 'mixed', 'loyalty_wallet') then
      raise exception 'SALE_PAYMENT_METHOD_NOT_ALLOWED' using errcode = 'P0001';$replacement$);
  perform set_config('lock_timeout', '5s', true);
  execute v_definition;
end;
$patch_sale_authorizer$;

do $patch_cashier_writer$
declare
  v_target regprocedure := 'public.pos_create_cloud_sale_cashier_legacy_r2b(text,text,text,text,jsonb,jsonb,jsonb,text,text)'::regprocedure;
  v_definition text := pg_get_functiondef(v_target);
  v_anchor text;
begin
  if md5(replace(v_definition, chr(13), '')) <> 'd13e2d848e7deb2fad1050867c5395a6' then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_DEFINITION_CHANGED';
  end if;
  v_anchor := '  v_non_cash_component numeric := 0;' || chr(10);
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_DECLARATION_ANCHOR_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, v_anchor || '  v_wallet_component numeric := 0;' || chr(10));
  v_anchor := '  v_has_non_cash boolean := false;' || chr(10);
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_FLAG_ANCHOR_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, v_anchor || '  v_has_wallet boolean := false;' || chr(10));

  v_anchor := $anchor$    if v_method is null or v_method not in ('cash','card','transfer','mixed') then
      raise exception 'SALE_PAYMENT_METHOD_NOT_ALLOWED:%', coalesce(v_method_raw, '') using errcode = 'P0001';$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_PAYMENT_ALLOWLIST_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$    if v_method is null or v_method not in ('cash','card','transfer','mixed','loyalty_wallet')
       or (v_method = 'loyalty_wallet' and not private.pos_loyalty_fin01_authorized_v1(v_license_id, v_sale_id, null)) then
      raise exception 'SALE_PAYMENT_METHOD_NOT_ALLOWED:%', coalesce(v_method_raw, '') using errcode = 'P0001';$replacement$);

  v_anchor := $anchor$    else
      v_non_cash_component := v_non_cash_component + v_payment_amount;
      v_has_non_cash := true;
    end if;$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_PAYMENT_CLASSIFICATION_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$    elsif v_method = 'loyalty_wallet' then
      v_wallet_component := v_wallet_component + v_payment_amount;
      v_has_wallet := true;
    else
      v_non_cash_component := v_non_cash_component + v_payment_amount;
      v_has_non_cash := true;
    end if;$replacement$);

  v_anchor := $anchor$    case when v_has_cash and v_has_non_cash then 'mixed' when v_has_cash then 'cash' when v_has_non_cash then coalesce(v_payment_method, 'non_cash') else coalesce(v_payment_method, 'unknown') end,$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_SALE_METHOD_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$    case when (v_has_cash and (v_has_non_cash or v_has_wallet)) or (v_has_non_cash and v_has_wallet) then 'mixed'
         when v_has_cash then 'cash' when v_has_non_cash then coalesce(v_payment_method, 'non_cash')
         when v_has_wallet then 'loyalty_wallet' else coalesce(v_payment_method, 'unknown') end,$replacement$);

  v_anchor := $anchor$        'cash_component', v_cash_component,
        'non_cash_component', v_non_cash_component,
        'payment_sum', v_payment_sum,$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_PAYMENT_SUMMARY_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$        'cash_component', v_cash_component,
        'non_cash_component', v_non_cash_component,
        'loyalty_wallet_component', v_wallet_component,
        'external_money_component', v_cash_component + v_non_cash_component,
        'payment_sum', v_payment_sum,$replacement$);

  v_anchor := $anchor$        non_cash_sales_total = coalesce(non_cash_sales_total, 0) + v_non_cash_component,
        expected_cash_total = coalesce(expected_cash_total, 0) + v_cash_component,$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_CASH_TOTALS_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$        non_cash_sales_total = coalesce(non_cash_sales_total, 0) + v_non_cash_component,
        loyalty_wallet_sales_total = coalesce(loyalty_wallet_sales_total, 0) + v_wallet_component,
        expected_cash_total = coalesce(expected_cash_total, 0) + v_cash_component,$replacement$);

  v_anchor := $anchor$        'payment_sum', v_payment_sum,
        'cash_received', v_cash_received,$anchor$;
  if cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_CASHIER_WRITER_AUDIT_SUMMARY_CHANGED';
  end if;
  v_definition := replace(v_definition, v_anchor, $replacement$        'payment_sum', v_payment_sum,
        'loyalty_wallet_component', v_wallet_component,
        'external_money_component', v_cash_component + v_non_cash_component,
        'cash_received', v_cash_received,$replacement$);
  perform set_config('lock_timeout', '5s', true);
  execute v_definition;
end;
$patch_cashier_writer$;

-- Keep cancelled wallet tenders out of the separate cash-session wallet total.
do $patch_wallet_cancellation$
declare
  v_target regprocedure := 'public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(text,text,text,text,text,text,text)'::regprocedure;
  v_definition text := pg_get_functiondef(v_target);
  v_anchor text := $anchor$            non_cash_sales_total = greatest(coalesce(s.non_cash_sales_total, 0) - greatest(v_sale_non_cash_component, 0), 0),
            updated_at = now(),$anchor$;
  v_replacement text := $replacement$            non_cash_sales_total = greatest(coalesce(s.non_cash_sales_total, 0) - greatest(v_sale_non_cash_component, 0), 0),
            loyalty_wallet_sales_total = greatest(coalesce(s.loyalty_wallet_sales_total, 0) - coalesce((
              select sum(p.amount) from public.pos_sale_payments p
              where p.license_id = v_license_id and p.sale_id = v_sale.id
                and p.method = 'loyalty_wallet'
            ), 0), 0),
            updated_at = now(),$replacement$;
begin
  if md5(replace(v_definition, chr(13), '')) <> 'e758a784bce48c81e6d6d6dc3020b60f'
     or cardinality(string_to_array(v_definition, v_anchor)) is distinct from 2 then
    raise exception 'LOY_FOUNDATION_WALLET_CANCELLATION_DEFINITION_CHANGED';
  end if;
  perform set_config('lock_timeout', '5s', true);
  execute replace(v_definition, v_anchor, v_replacement);
end;
$patch_wallet_cancellation$;

-- Keep all internal routines callable only from trusted function owners.
alter function private.pos_loyalty_default_pharmacy_policy_v1() owner to postgres;
alter function private.pos_loyalty_license_eligible_v1(uuid) owner to postgres;
alter function private.pos_loyalty_request_has_wallet_v1(jsonb) owner to postgres;
alter function private.pos_loyalty_fin01_authorized_v1(uuid,text,numeric) owner to postgres;
alter function private.pos_loyalty_sale_lines_v1(uuid,text,jsonb) owner to postgres;
alter function private.pos_loyalty_expire_account_v1(uuid,uuid,uuid) owner to postgres;
alter function private.pos_loyalty_authorize_fin01_request_v1(jsonb,jsonb,jsonb,text,text,text) owner to postgres;
alter function private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text) owner to postgres;
alter function private.pos_loyalty_reverse_cancelled_sale_v1(uuid,text,text) owner to postgres;
alter function private.pos_loyalty_on_sale_cancel_v1() owner to postgres;

revoke all on function private.pos_loyalty_default_pharmacy_policy_v1() from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_license_eligible_v1(uuid) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_request_has_wallet_v1(jsonb) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_fin01_authorized_v1(uuid,text,numeric) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_sale_lines_v1(uuid,text,jsonb) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_expire_account_v1(uuid,uuid,uuid) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_authorize_fin01_request_v1(jsonb,jsonb,jsonb,text,text,text) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_process_financial_sale_v1(uuid,text,text,text,text) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_reverse_cancelled_sale_v1(uuid,text,text) from public, anon, authenticated, service_role;
revoke all on function private.pos_loyalty_on_sale_cancel_v1() from public, anon, authenticated, service_role;

alter function public.pos_loyalty_get_program_policy_v1(text,text,text,text) owner to postgres;
alter function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb) owner to postgres;
alter function public.pos_loyalty_customer_summary_v1(text,text,text,text,text) owner to postgres;
revoke all on function public.pos_loyalty_get_program_policy_v1(text,text,text,text) from public, anon, authenticated, service_role;
revoke all on function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb) from public, anon, authenticated, service_role;
revoke all on function public.pos_loyalty_customer_summary_v1(text,text,text,text,text) from public, anon, authenticated, service_role;
grant execute on function public.pos_loyalty_get_program_policy_v1(text,text,text,text) to anon, authenticated;
grant execute on function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb) to anon, authenticated;
grant execute on function public.pos_loyalty_customer_summary_v1(text,text,text,text,text) to anon, authenticated;

comment on function public.pos_loyalty_get_program_policy_v1(text,text,text,text) is
  'Read Pharmacy Pro Cloud loyalty policy and liability summary after settings_controls authorization.';
comment on function public.pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb) is
  'Save a versioned Pharmacy Pro Cloud loyalty policy; program status remains unchanged.';
comment on function public.pos_loyalty_customer_summary_v1(text,text,text,text,text) is
  'Read the customer wallet balance and ledger after pos or reports authorization.';

notify pgrst, 'reload schema';

commit;
