-- ECOM-POS-READY-CONVERSION-P1
-- A legitimate ready fulfillment state can complete the same already-paid
-- generationless POS conversion while its original fulfillment reservation is
-- still live. The shared FIN01 proof and legacy completion gate remain the
-- only authorization; expired holds continue through reconciliation only.
set local lock_timeout = '5s';

do $ready_proof_patch$
declare
  v_oid regprocedure := 'private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$or p_order.fulfillment_status is distinct from 'preparing'$anchor$;
  v_patch constant text := $patch$or (p_order.fulfillment_status is distinct from 'preparing'
       and p_order.fulfillment_status is distinct from 'ready')$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_READY_PROOF_DEFINITION_DRIFT';
  end if;
  execute pg_catalog.replace(v_definition,v_anchor,v_patch);
end;
$ready_proof_patch$;

do $ready_completion_patch$
declare
  v_oid regprocedure := 'private.pos_ecom_legacy_sale_completion_allowed_v1(public.ecommerce_orders,jsonb,uuid,text,text,text,text)'::regprocedure;
  v_definition text := pg_catalog.pg_get_functiondef(v_oid);
  v_anchor constant text := $anchor$and p_order.fulfillment_status='preparing'$anchor$;
  v_patch constant text := $patch$and p_order.fulfillment_status in ('preparing','ready')$patch$;
begin
  if pg_catalog.cardinality(pg_catalog.string_to_array(v_definition,v_anchor))<>2 then
    raise exception 'POS_ECOM_READY_COMPLETION_DEFINITION_DRIFT';
  end if;
  execute pg_catalog.replace(v_definition,v_anchor,v_patch);
end;
$ready_completion_patch$;

alter function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text) owner to postgres;
alter function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text) security definer;
alter function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text) set search_path = '';
revoke all on function private.pos_ecom_review_cloud_proof_v1(public.ecommerce_orders,text,text)
  from public,anon,authenticated,service_role;

alter function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) owner to postgres;
alter function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) security definer;
alter function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) set search_path = '';
revoke all on function private.pos_ecom_legacy_sale_completion_allowed_v1(
  public.ecommerce_orders,jsonb,uuid,text,text,text,text
) from public,anon,authenticated,service_role;
