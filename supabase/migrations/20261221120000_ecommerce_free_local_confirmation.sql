begin;

-- Commercial acknowledgement only. No financial projection is created.
create table private.ecommerce_free_local_confirmations (
  license_id uuid not null,
  order_id uuid not null,
  attempt_id text not null,
  actor_key text not null,
  device_ref text not null,
  claim_token uuid not null,
  draft_id text not null,
  sale_id text not null,
  conversion_key text not null,
  local_receipt_id text,
  confirmed_at timestamptz,
  confirmation_xid xid8,
  primary key (license_id, order_id, attempt_id),
  unique (license_id, device_ref, local_receipt_id)
);
alter table private.ecommerce_free_local_confirmations enable row level security;
revoke all on private.ecommerce_free_local_confirmations from public, anon, authenticated, service_role;

create function private.ecommerce_free_local_enabled(p_license_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select coalesce((
    select e.is_entitled and e.plan_code = 'free_trial'
      and e.effective_features->>'cloud_sales_cashier' = 'false'
      and e.effective_features->>'cloud_sales_credit' = 'false'
      and e.effective_features->>'cloud_cash_sync' = 'false'
      and coalesce(e.effective_features->>'ecommerce_stock_reservation','false') = 'false'
    from private.license_entitlement_state_v1(p_license_id) e
  ),false);
$$;
revoke all on function private.ecommerce_free_local_enabled(uuid) from public, anon, authenticated, service_role;

-- Capture the authenticated actor at first reservation, under the existing
-- order-row lock. An idempotent begin cannot adopt a prior attempt.
do $$
declare
  target regprocedure := 'private.ecommerce_begin_pos_conversion_authorized_v1(jsonb,uuid,uuid,text,text,text,text)'::regprocedure;
  body text := pg_get_functiondef(target);
  anchor text := '  update public.ecommerce_orders' || chr(10) || '  set pos_conversion_status = ''reserved'',';
begin
  if cardinality(string_to_array(body,anchor)) <> 2 or strpos(body,'for update;') = 0
    or strpos(body,'private.pos_ecom_order_has_financial_conflict_v1(v_order)') = 0 then
    raise exception 'ECOMMERCE_FREE_LOCAL_BEGIN_DRIFT';
  end if;
  execute replace(body, anchor, $inject$
  if private.ecommerce_free_local_enabled(v_license_id) then
    insert into private.ecommerce_free_local_confirmations
      (license_id,order_id,attempt_id,actor_key,device_ref,claim_token,draft_id,sale_id,conversion_key)
    values (v_license_id,v_order.id,v_attempt_id,p_auth->>'actor_key',p_auth->>'device_id',
      p_claim_token,v_draft_id,v_sale_id,v_conversion_key);
  end if;
$inject$ || anchor);
end;
$$;

create function private.ecommerce_free_local_projection_allowed(
  p_old public.ecommerce_orders, p_new public.ecommerce_orders
) returns boolean language sql stable security definer set search_path='' as $$
  select p_old.status = 'accepted' and p_old.pos_conversion_status = 'reserved'
    and p_old.pos_financial_review_generation is null
    and p_new.status = 'converted_to_sale' and p_new.pos_conversion_status = 'completed'
    and p_new.pos_visibility_status = 'archived'
    and (to_jsonb(p_new)-array['public_order_code','status','pos_conversion_status',
       'pos_visibility_status','converted_sale_id','converted_at','updated_at'])
      = (to_jsonb(p_old)-array['public_order_code','status','pos_conversion_status',
       'pos_visibility_status','converted_sale_id','converted_at','updated_at'])
    and exists(select 1 from private.ecommerce_free_local_confirmations c
      where c.license_id=p_old.license_id and c.order_id=p_old.id
        and c.attempt_id=p_old.pos_conversion_attempt_id
        and c.sale_id=p_old.pos_conversion_sale_id and c.sale_id=p_new.converted_sale_id
        and c.confirmed_at=p_new.converted_at and c.confirmation_xid=pg_current_xact_id());
$$;
revoke all on function private.ecommerce_free_local_projection_allowed(public.ecommerce_orders,public.ecommerce_orders)
  from public, anon, authenticated, service_role;

-- The completed Local acknowledgement is only commercial evidence for this
-- exact order. It can authorize ordinary delivery progression, not a Cloud
-- sale, stock write, FIN01 operation, charge, cancellation or claim change.
create function private.ecommerce_free_local_linked_v1(p_order public.ecommerce_orders)
returns boolean language sql stable security definer set search_path='' as $$
  select coalesce(p_order.status='converted_to_sale'
    and p_order.pos_conversion_status='completed'
    and p_order.pos_financial_review_generation is null
    and p_order.pos_financial_review is null
    and exists(select 1 from private.ecommerce_free_local_confirmations c
      where c.license_id=p_order.license_id and c.order_id=p_order.id
        and c.attempt_id=p_order.pos_conversion_attempt_id
        and c.sale_id=p_order.converted_sale_id and c.sale_id=p_order.pos_conversion_sale_id
        and c.claim_token=p_order.pos_claim_token and c.draft_id=p_order.pos_draft_id
        and c.device_ref=p_order.pos_conversion_actor_ref and c.device_ref=p_order.pos_claim_actor_ref
        and c.conversion_key=p_order.pos_conversion_key and c.confirmed_at=p_order.converted_at
        and c.local_receipt_id is not null and c.confirmation_xid is not null),false);
$$;
revoke all on function private.ecommerce_free_local_linked_v1(public.ecommerce_orders)
  from public, anon, authenticated, service_role;

do $$
declare
  body text := pg_get_functiondef('private.pos_ecom_legacy_reconciliation_guard_v1()'::regprocedure);
  anchor text := '  if private.pos_ecom_normal_cancel_projection_v1(old,new) then';
begin
  if cardinality(string_to_array(body,anchor)) <> 2 then raise exception 'ECOMMERCE_FREE_LOCAL_GUARD_DRIFT'; end if;
  execute replace(body, anchor, $inject$
  if private.ecommerce_free_local_projection_allowed(old,new) then
    return new;
  end if;
  if new.fulfillment_status in ('ready','out_for_delivery','completed')
     and private.ecommerce_free_local_linked_v1(old)
     and private.pos_ecom_fulfillment_advance_projection_v1(old,new) then
    return new;
  end if;
$inject$ || anchor);
end;
$$;

-- Present confirmed Local orders as concluded without supplying any FIN01 proof.
do $$
declare
  body text := pg_get_functiondef('private.pos_ecom_order_financial_snapshot_v1(uuid,uuid,jsonb)'::regprocedure);
  anchor text := '  elsif v_order.pos_financial_review->>''state'' = ''review_protected'' then';
begin
  if cardinality(string_to_array(body,anchor)) <> 2 then raise exception 'ECOMMERCE_FREE_LOCAL_SNAPSHOT_DRIFT'; end if;
  execute replace(body, anchor, $inject$
  elsif v_order.license_id=p_license_id and private.ecommerce_free_local_linked_v1(v_order) then
    v_financial_state := 'converted_sale';
$inject$ || anchor);
end;
$$;

create function public.ecommerce_confirm_free_local_sale_v1(
  p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text,
  p_order_id uuid, p_claim_token uuid, p_draft_id text, p_attempt_id text,
  p_sale_id text, p_conversion_key text, p_local_receipt_id text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  a jsonb;
  o public.ecommerce_orders%rowtype;
  c private.ecommerce_free_local_confirmations%rowtype;
  v_license uuid;
  v_at timestamptz;
  v_changed boolean := false;
begin
  a := private.ecommerce_pos_draft_authorize_v1(p_license_key,p_device_fingerprint,p_security_token,
    p_staff_session_token,'ecommerce_complete_pos_conversion');
  if coalesce((a->>'success')::boolean,false) is false then return a; end if;
  v_license := (a->>'license_id')::uuid;
  if not private.ecommerce_free_local_enabled(v_license)
    or nullif(btrim(p_local_receipt_id),'') is null or length(p_local_receipt_id)>200 then
    return private.ecommerce_orders_error_v1('ECOMMERCE_FREE_LOCAL_CONFIRMATION_UNVERIFIED');
  end if;

  select * into o from public.ecommerce_orders where id=p_order_id and license_id=v_license for update;
  select * into c from private.ecommerce_free_local_confirmations
    where license_id=v_license and order_id=p_order_id and attempt_id=p_attempt_id;
  if o.id is null or c.order_id is null or o.pos_financial_review_generation is not null
    or o.pos_financial_review is not null
    or c.actor_key is distinct from a->>'actor_key' or c.device_ref is distinct from a->>'device_id'
    or c.claim_token is distinct from p_claim_token or c.draft_id is distinct from p_draft_id
    or c.sale_id is distinct from p_sale_id or c.conversion_key is distinct from p_conversion_key
    or p_draft_id is distinct from 'ecom-'||p_order_id::text or p_sale_id is distinct from p_draft_id
    or p_conversion_key is distinct from 'ecommerce:'||p_order_id::text
    or o.pos_claim_token is distinct from p_claim_token or o.pos_claim_actor_ref is distinct from c.device_ref
    or o.pos_draft_status is distinct from 'prepared' or o.pos_draft_id is distinct from p_draft_id
    or o.pos_conversion_attempt_id is distinct from p_attempt_id or o.pos_conversion_actor_ref is distinct from c.device_ref
    or o.pos_conversion_sale_id is distinct from p_sale_id or o.pos_conversion_key is distinct from p_conversion_key then
    return private.ecommerce_orders_error_v1('ECOMMERCE_FREE_LOCAL_CONFIRMATION_UNVERIFIED');
  end if;

  if c.confirmed_at is not null then
    if c.local_receipt_id is distinct from p_local_receipt_id or o.converted_sale_id is distinct from c.sale_id
      or o.status is distinct from 'converted_to_sale' or o.pos_conversion_status is distinct from 'completed' then
      return private.ecommerce_orders_error_v1('ECOMMERCE_FREE_LOCAL_CONFIRMATION_UNVERIFIED');
    end if;
    v_at := c.confirmed_at;
  else
    if o.status is distinct from 'accepted' or o.pos_conversion_status is distinct from 'reserved'
      -- The Store also collects for ready orders and deliveries already in transit.
      or not coalesce(o.fulfillment_status in ('preparing','ready')
        or (o.fulfillment_status='out_for_delivery' and o.fulfillment_method='delivery'),false)
      or private.pos_ecom_order_has_financial_conflict_v1(o)
      or exists(select 1 from public.ecommerce_order_inventory_reservations r
        where r.license_id=v_license and r.order_id=p_order_id and r.status='reserved') then
      return private.ecommerce_orders_error_v1('ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED');
    end if;
    v_at := now();
    begin
      update private.ecommerce_free_local_confirmations set local_receipt_id=p_local_receipt_id,
        confirmed_at=v_at, confirmation_xid=pg_current_xact_id()
        where license_id=v_license and order_id=p_order_id and attempt_id=p_attempt_id;
    exception when unique_violation then
      return private.ecommerce_orders_error_v1('ECOMMERCE_FREE_LOCAL_CONFIRMATION_UNVERIFIED');
    end;
    update public.ecommerce_orders set status='converted_to_sale', pos_conversion_status='completed',
      converted_sale_id=p_sale_id, converted_at=v_at, pos_visibility_status='archived', updated_at=v_at
      where id=p_order_id and license_id=v_license;
    insert into public.ecommerce_order_events
      (order_id,portal_id,license_id,event_type,actor_type,actor_ref,message,payload)
      values (o.id,o.portal_id,v_license,'order_converted_to_pos_sale',a->>'actor_type',c.actor_key,
        'Confirmación comercial Free Local',jsonb_build_object('saleId',p_sale_id,'attemptId',p_attempt_id));
    perform private.broadcast_ecommerce_order_change_v1(v_license,o.id,'converted_to_sale','converted_to_sale');
    v_changed := true;
  end if;
  return jsonb_build_object('success',true,'changed',v_changed,'idempotent',not v_changed,
    'contractVersion',2,'orderId',p_order_id,'orderStatus','converted_to_sale','conversionStatus','completed',
    'convertedSaleId',p_sale_id,'convertedAt',v_at,'conversionKey',p_conversion_key);
end;
$$;
revoke all on function public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.ecommerce_confirm_free_local_sale_v1(text,text,text,text,uuid,uuid,text,text,text,text,text)
  to anon, authenticated, service_role;
commit;
