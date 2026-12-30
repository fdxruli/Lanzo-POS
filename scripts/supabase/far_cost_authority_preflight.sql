-- Read-only release guard. Run on the actual target immediately before applying.
-- Every expected definition, owner, search_path and ACL must match. STOP on any row.
with expected(name,args,definition_hash,owner,security_definer,config,acl) as (values
  ('apply_sale_inventory_effects','p_license_id uuid, p_sale_id text, p_allocations jsonb, p_actor_device_id uuid, p_actor_staff_user_id uuid, p_actor_key text, p_actor_name text, p_idempotency_key text','1e16aaed4345f55c5798a2044e0b77f3','postgres',true,'["search_path=pg_catalog, public, private, pg_temp"]'::jsonb,'{postgres=X/postgres}'),
  ('apply_sale_inventory_effects_direct_rest_inv5','p_license_id uuid, p_sale_id text, p_allocations jsonb, p_actor_device_id uuid, p_actor_staff_user_id uuid, p_actor_key text, p_actor_name text, p_idempotency_key text','3c043e7cc570cd3e17b2e892cfae6554','postgres',true,'["search_path=\"\""]'::jsonb,'{postgres=X/postgres}'),
  ('consume_layaway_stock_v1','p_license_id uuid, p_layaway_id text, p_sale_id text, p_actor_device_id uuid, p_actor_staff_user_id uuid, p_actor_key text, p_actor_name text, p_idempotency_key text','731a2a3230a3f4c0a0f1ca937b0922b2','postgres',true,'["search_path=\"\""]'::jsonb,'{postgres=X/postgres}'),
  ('far001_report_line_cost','p_item pos_sale_items','d05177b5cb3da6625bab0915840e94ae','postgres',false,'["search_path=\"\""]'::jsonb,'{postgres=X/postgres}'),
  ('far_001_add_inventory_entry','p_pharmacy_receipt boolean, p_legacy_status boolean, p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_product_id text, p_batch_id text, p_quantity numeric, p_input_unit text, p_base_quantity numeric, p_base_unit text, p_unit_cost numeric, p_supplier text, p_manufacturer_batch_id text, p_expiry_date timestamp with time zone, p_occurred_at timestamp with time zone, p_entry_kind text, p_metadata jsonb, p_idempotency_key text','3678aa61dd4058e0c580330c18b93c63','postgres',true,'["search_path=\"\""]'::jsonb,'{postgres=X/postgres}'),
  ('pos_product_batch_to_jsonb','p_row pos_product_batches','0d913bd99bd772c01abf3497934d964c','postgres',false,'["search_path=\"\""]'::jsonb,'{postgres=X/postgres}'),
  ('r2b_finalize_inventory_costs_v1','p_license_id uuid, p_sale_id text','338321edd4021753d91b225e01a5ad37','postgres',true,'["search_path=\"\""]'::jsonb,'{postgres=X/postgres}'),
  ('record_pos_inventory_movement','p_license_id uuid, p_product_id text, p_batch_id text, p_sale_id text, p_sale_item_id text, p_movement_type text, p_quantity numeric, p_previous_stock numeric, p_new_stock numeric, p_previous_batch_stock numeric, p_new_batch_stock numeric, p_unit_cost numeric, p_reason text, p_source text, p_actor_device_id uuid, p_actor_staff_user_id uuid, p_actor_key text, p_actor_name text, p_idempotency_key text, p_metadata jsonb','14c63bd4a76695cea18eda948d6e0985','postgres',true,'["search_path=\"\""]'::jsonb,'{postgres=X/postgres}'),
  ('resolve_sale_inventory_allocations_direct_rest_inv5','p_license_id uuid, p_items jsonb, p_sale_id text','c5fded3834dd35e28843e86aaae494ce','postgres',true,'["search_path=\"\""]'::jsonb,'{postgres=X/postgres}')
), actual as (
  select p.proname as name,pg_get_function_identity_arguments(p.oid) as args,
    md5(pg_get_functiondef(p.oid)) as definition_hash,pg_get_userbyid(p.proowner) as owner,
    p.prosecdef as security_definer,to_jsonb(p.proconfig) as config,p.proacl::text as acl
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private'
)
select e.name,e.args,e.definition_hash as expected_hash,a.definition_hash as actual_hash
from expected e left join actual a on a.name=e.name and a.args=e.args
where (a.definition_hash,a.owner,a.security_definer,a.config,a.acl) is distinct from
      (e.definition_hash,e.owner,e.security_definer,e.config,e.acl);
