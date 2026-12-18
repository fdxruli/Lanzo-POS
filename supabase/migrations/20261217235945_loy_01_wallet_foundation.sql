-- LOY-01 foundation, intentionally inert. No writer or client RPC is installed.
-- Do not apply until the rest of LOY-01 and its transactional tests are reviewed.
-- Commercial activation is impossible under this migration.

create table private.loyalty_policies (
  license_id uuid primary key references public.licenses(id),
  program_enabled boolean not null default false check (program_enabled = false),
  emission_enabled boolean not null default false check (emission_enabled = false),
  validity_days integer not null default 180 check (validity_days between 1 and 3650),
  minimum_redemption_cents bigint not null default 1000 check (minimum_redemption_cents >= 0),
  maximum_redemption_basis_points integer not null default 2000 check (maximum_redemption_basis_points between 0 and 10000),
  monthly_budget_cents bigint check (monthly_budget_cents >= 0),
  rules jsonb not null default '{"tiers":[{"margin_bps":0,"reward_bps":0},{"margin_bps":1500,"reward_bps":100},{"margin_bps":2500,"reward_bps":200},{"margin_bps":4000,"reward_bps":300}],"currency":"MXN"}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(rules) = 'object')
);

create table private.loyalty_exclusions (
  license_id uuid not null references private.loyalty_policies(license_id),
  kind text not null check (kind in ('product', 'category', 'laboratory')),
  reference_id text not null check (length(btrim(reference_id)) > 0),
  primary key (license_id, kind, reference_id)
);

create table private.loyalty_wallets (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null references public.licenses(id),
  customer_id text not null references public.pos_customers(id),
  created_at timestamptz not null default now(),
  unique (license_id, customer_id),
  unique (license_id, id)
);

-- The existing customer PK is globally unique, but is not a composite tenant FK.
-- Enforce the tenant binding before accepting the identity.
create function private.loyalty_check_wallet_customer_v1()
returns trigger language plpgsql set search_path = '' as $$
begin
  if not exists (select 1 from public.pos_customers c
    where c.id = new.customer_id and c.license_id = new.license_id and c.deleted_at is null) then
    raise exception 'LOYALTY_CUSTOMER_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger loyalty_wallet_customer_check
before insert or update of license_id, customer_id on private.loyalty_wallets
for each row execute function private.loyalty_check_wallet_customer_v1();

-- A row is a permanent economic event; a future writer must serialize changes
-- on the wallet and implement lot accounting, deficits and event-specific checks.
create table private.loyalty_events (
  id uuid primary key default gen_random_uuid(),
  license_id uuid not null,
  wallet_id uuid not null,
  operation_id uuid references public.pos_financial_operations(id),
  event_key text not null check (length(btrim(event_key)) > 0),
  event_type text not null check (event_type in ('issue','redeem','expire','restore','compensate','deficit')),
  amount_cents bigint not null check (amount_cents > 0),
  expires_at timestamptz,
  source_event_id uuid,
  rule_snapshot jsonb not null,
  created_at timestamptz not null default now(),
  unique (license_id, id),
  unique (license_id, wallet_id, id),
  unique (license_id, event_key),
  foreign key (license_id, wallet_id) references private.loyalty_wallets(license_id, id),
  foreign key (license_id, source_event_id) references private.loyalty_events(license_id, id),
  check (jsonb_typeof(rule_snapshot) = 'object'),
  check (event_type <> 'issue' or expires_at is not null),
  check ((event_type = 'expire' and operation_id is null and source_event_id is not null)
      or (event_type <> 'expire' and operation_id is not null))
);
create unique index loyalty_one_issue_per_operation
  on private.loyalty_events (license_id, operation_id) where event_type = 'issue';
create unique index loyalty_one_redemption_per_operation
  on private.loyalty_events (license_id, operation_id) where event_type = 'redeem';
create index loyalty_events_wallet_created
  on private.loyalty_events (license_id, wallet_id, created_at, id);

create function private.loyalty_check_event_operation_v1()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.operation_id is not null and not exists (select 1 from public.pos_financial_operations o
    where o.id = new.operation_id and o.license_id = new.license_id) then
    raise exception 'LOYALTY_OPERATION_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if new.source_event_id is not null and not exists (
    select 1 from private.loyalty_events e where e.license_id = new.license_id
      and e.id = new.source_event_id and e.wallet_id = new.wallet_id
  ) then
    raise exception 'LOYALTY_SOURCE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger loyalty_event_operation_check before insert on private.loyalty_events
for each row execute function private.loyalty_check_event_operation_v1();

create function private.loyalty_reject_event_mutation_v1()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'LOYALTY_EVENT_IMMUTABLE' using errcode = 'P0001';
end;
$$;
create trigger loyalty_event_immutable before update or delete on private.loyalty_events
for each row execute function private.loyalty_reject_event_mutation_v1();

alter table private.loyalty_policies enable row level security;
alter table private.loyalty_exclusions enable row level security;
alter table private.loyalty_wallets enable row level security;
alter table private.loyalty_events enable row level security;
revoke all on private.loyalty_policies, private.loyalty_exclusions, private.loyalty_wallets, private.loyalty_events from public, anon, authenticated, service_role;
revoke all on function private.loyalty_check_wallet_customer_v1(), private.loyalty_check_event_operation_v1(), private.loyalty_reject_event_mutation_v1() from public, anon, authenticated, service_role;

-- Preview helper only. Inputs must already be attested by the future financial
-- writer; this function neither reads a sale nor writes or authorizes a reward.
create function private.loyalty_preset_reward_cents_v1(
  p_net_cents bigint, p_cost_cents bigint, p_cost_verified boolean, p_product_eligible boolean
) returns bigint language sql immutable set search_path = '' as $$
  select case
    when p_cost_verified is not true or p_product_eligible is not true
      or p_net_cents is null or p_cost_cents is null or p_net_cents <= 0
      or p_cost_cents < 0 or p_cost_cents >= p_net_cents then 0::bigint
    else floor(p_net_cents::numeric * case
      when (p_net_cents::numeric - p_cost_cents) * 100 >= p_net_cents::numeric * 40 then 3
      when (p_net_cents::numeric - p_cost_cents) * 100 >= p_net_cents::numeric * 25 then 2
      when (p_net_cents::numeric - p_cost_cents) * 100 >= p_net_cents::numeric * 15 then 1
      else 0 end / 100)::bigint
  end;
$$;
revoke all on function private.loyalty_preset_reward_cents_v1(bigint,bigint,boolean,boolean) from public, anon, authenticated, service_role;

-- Immutable consumption edges preserve the original issue and its expiration.
-- These private primitives are NOT wired to any public financial writer yet.
create table private.loyalty_lot_consumptions (
  license_id uuid not null,
  wallet_id uuid not null,
  redemption_event_id uuid not null,
  issue_event_id uuid not null,
  amount_cents bigint not null check (amount_cents > 0),
  primary key (license_id, redemption_event_id, issue_event_id),
  foreign key (license_id, wallet_id, redemption_event_id)
    references private.loyalty_events (license_id, wallet_id, id),
  foreign key (license_id, wallet_id, issue_event_id)
    references private.loyalty_events (license_id, wallet_id, id)
);
create index loyalty_lot_consumptions_issue
  on private.loyalty_lot_consumptions (license_id, wallet_id, issue_event_id);
alter table private.loyalty_lot_consumptions enable row level security;
revoke all on private.loyalty_lot_consumptions from public, anon, authenticated, service_role;
create trigger loyalty_lot_consumptions_immutable
before update or delete on private.loyalty_lot_consumptions
for each row execute function private.loyalty_reject_event_mutation_v1();

-- Must be invoked by a future FIN01 integration inside the same transaction.
-- Locks the wallet before reading the derived balance, checks the operation's
-- tenant/type, consumes earliest-expiring issues and fails atomically. No
-- browser role can invoke it. Policy and sale eligibility must be checked by
-- that integration; they are not inferred from this low-level helper.
create function private.loyalty_consume_lots_v1(
  p_license_id uuid, p_wallet_id uuid, p_operation_id uuid,
  p_event_key text, p_amount_cents bigint
) returns uuid language plpgsql set search_path = '' as $$
declare
  v_wallet private.loyalty_wallets%rowtype;
  v_existing private.loyalty_events%rowtype;
  v_event_id uuid;
  v_remaining bigint;
  v_amount bigint;
  v_lot record;
  v_now timestamptz;
begin
  if p_amount_cents is null or p_amount_cents <= 0
     or nullif(btrim(p_event_key), '') is null then
    raise exception 'LOYALTY_INVALID_CONSUMPTION' using errcode = 'P0001';
  end if;
  select * into v_wallet from private.loyalty_wallets w
    where w.license_id = p_license_id and w.id = p_wallet_id for update;
  if not found then raise exception 'LOYALTY_WALLET_UNAVAILABLE' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.pos_financial_operations o
      where o.id = p_operation_id and o.license_id = p_license_id
        and o.operation_type in ('sale.cashier', 'sale.cashier_inventory')) then
    raise exception 'LOYALTY_OPERATION_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_existing from private.loyalty_events e
    where e.license_id = p_license_id and e.event_key = p_event_key;
  if found then
    if v_existing.wallet_id is distinct from p_wallet_id
       or v_existing.operation_id is distinct from p_operation_id
       or v_existing.event_type <> 'redeem'
       or v_existing.amount_cents is distinct from p_amount_cents then
      raise exception 'LOYALTY_IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
    end if;
    return v_existing.id;
  end if;
  if not exists (select 1 from public.pos_customers c
      where c.id = v_wallet.customer_id and c.license_id = p_license_id and c.deleted_at is null for share) then
    raise exception 'LOYALTY_CUSTOMER_UNAVAILABLE' using errcode = 'P0001';
  end if;
  v_now := clock_timestamp();
  if not exists (select 1 from public.pos_financial_operations o
      where o.id = p_operation_id and o.license_id = p_license_id and o.status = 'processing') then
    raise exception 'LOYALTY_OPERATION_NOT_PROCESSING' using errcode = 'P0001';
  end if;
  insert into private.loyalty_events
    (license_id, wallet_id, operation_id, event_key, event_type, amount_cents, rule_snapshot)
    values (p_license_id, p_wallet_id, p_operation_id, p_event_key, 'redeem', p_amount_cents, '{}'::jsonb)
    returning id into v_event_id;
  v_remaining := p_amount_cents;
  for v_lot in
    select e.id, e.amount_cents - coalesce(sum(c.amount_cents), 0)::bigint as available
    from private.loyalty_events e
    join public.pos_financial_operations issue_op on issue_op.id = e.operation_id
      and issue_op.license_id = e.license_id and issue_op.status = 'completed'
    left join private.loyalty_lot_consumptions c
      on c.license_id = e.license_id and c.wallet_id = e.wallet_id and c.issue_event_id = e.id
    where e.license_id = p_license_id and e.wallet_id = p_wallet_id
      and e.event_type = 'issue' and e.expires_at > v_now
      and e.operation_id <> p_operation_id
    group by e.id, e.amount_cents, e.expires_at, e.created_at
    order by e.expires_at, e.created_at, e.id
  loop
    if v_lot.available > 0 then
      v_amount := least(v_remaining, v_lot.available);
      insert into private.loyalty_lot_consumptions
        (license_id, wallet_id, redemption_event_id, issue_event_id, amount_cents)
      values (p_license_id, p_wallet_id, v_event_id, v_lot.id, v_amount);
      v_remaining := v_remaining - v_amount;
      exit when v_remaining = 0;
    end if;
  end loop;
  if v_remaining <> 0 then
    raise exception 'LOYALTY_INSUFFICIENT_BALANCE' using errcode = 'P0001';
  end if;
  return v_event_id;
end;
$$;
revoke all on function private.loyalty_consume_lots_v1(uuid,uuid,uuid,text,bigint) from public, anon, authenticated, service_role;
