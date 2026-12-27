#!/usr/bin/env bash
# Execute only after the disposable LOY-FOUNDATION-01 integration suite.
set -euo pipefail
[[ "$PGHOST" == 127.0.0.1 && "$PGDATABASE" == loy_foundation_01_fixture ]]
fixture_sql() {
  echo 'begin;'
  echo "set local fixture.variant = '$1';"
  sed -n '/^create or replace function private.reports_is_admin/,/^create or replace function private.assert/{ /^create or replace function private.assert/!p; }' supabase/migrations/20260625031439_*.sql
  sed -n '/^create or replace function private.reports_scope_allowed/,/^create or replace function private.reports_source_metadata/{ /^create or replace function private.reports_source_metadata/!p; }' supabase/migrations/20260625031439_*.sql
  sed -n '/^create or replace function private.sales_final_scope_staff_filter/,/^\$\$;/p' supabase/migrations/20260727220529_*.sql
  # The financial fixture has no Reports RPC. Rebuild the v2 wrapper as in F02,
  # supplying synthetic actors and a narrow delegate using the real scope helper.
  wrapper=$(sed -n '/^create or replace function public.pos_get_sales_final_history(/,/^\$function\$;/p' supabase/migrations/20260906000110_*.sql |
    sed 's/pos_get_sales_final_history(/pos_get_sales_final_history_v2(/;s/pos_get_sales_final_history_unlimited(/pos_get_sales_final_history_unlimited_v2(/;s/p_offset integer default 0/& , p_laboratory_id text default null/;s/\$17, \$18$/&, $19/')
  echo "$wrapper"
  echo "$wrapper" | sed '/^declare/,$d;s/pos_get_sales_final_history_v2(/pos_get_sales_final_history_unlimited_v2(/'
  cat <<'SQL'
declare
  ctx jsonb := private.validate_pos_sync_context($1,$2,$3,$4);
  staff uuid := private.sales_final_scope_staff_filter(ctx,p_scope,p_staff_user_id);
begin
  return jsonb_build_object('success',true,'rows',(
    select coalesce(jsonb_agg(jsonb_build_object('id',id) order by id),'[]'::jsonb)
    from pg_temp.fixture_sales where license_id=(ctx->>'license_id')::uuid
      and (staff is null or staff_user_id=staff)));
end;
$function$;
create or replace function private.validate_pos_sync_context(p_license_key text,p_device_fingerprint text,
  p_security_token text default null,p_staff_session_token text default null)
returns jsonb language sql as $$
  select jsonb_build_object('license_id',$1,'device_role',case when $4='owner' then 'admin' else 'staff' end,
    'staff_user_id',case when $4 <> 'owner' then '00000000-0000-0000-0000-0000000000aa' end,
    'staff_permissions',jsonb_build_object('reports',$4 in ('mine','audit'),'reports_global',$4='audit'))
$$;
create temp table fixture_sales as
  select license_id,id,case when id='loy-expiry-sale' then '00000000-0000-0000-0000-0000000000aa'::uuid
    else '00000000-0000-0000-0000-0000000000bb'::uuid end as staff_user_id
  from public.pos_sales;
create temp table original as select oid,proacl,proowner,proconfig,prosecdef from pg_proc where proname='pos_get_sales_final_history_v2';
do $test$
declare
  variant text := current_setting('fixture.variant');
  body text := (select pg_get_functiondef(oid) from original);
  anchor text := case when variant like '%projection' then E'end\n      order by ordinal'
                      when variant like '%delegate' then 'public.pos_get_sales_final_history_unlimited_v2('
                      else 'and s.id = history_row.row_data->>''id''' end;
begin
  if variant = 'CRLF' then
    execute replace(body, E'\n', E'\r\n');
    assert (select strpos(prosrc, E'end\r\n      order by ordinal') > 0 from pg_proc where oid in (select oid from original));
  elsif variant like 'missing-%' then
    execute replace(body, anchor, case when variant='missing-delegate' then replace(anchor,'(', ' (')
                                     else replace(anchor,' ','  ') end);
  elsif variant like 'duplicate-%' then
    execute replace(body, 'declare', 'declare /* ' || anchor || '; */');
  end if;
end;
$test$;
SQL
  sed '/^begin;$/d;/^commit;$/d' supabase/migrations/20261228120000_sales_history_receipt_loyalty.sql
  if [[ $1 == missing-* || $1 == duplicate-* ]]; then
    echo 'rollback;'
    return
  fi
  cat <<'SQL'
create function pg_temp.history(actor text, tenant text default '00000000-0000-0000-0000-000000000001', scope text default 'license')
returns jsonb language sql as $$
  select public.pos_get_sales_final_history_v2(tenant,'lab-device-a','lab-device-token-a',actor,p_scope=>scope)->'rows'
$$;
do $$
declare
  page jsonb := pg_temp.history('owner');
  mine jsonb := pg_temp.history('mine',scope=>'mine');
begin
  assert page is not null and page = pg_temp.history('audit') and page = pg_temp.history('owner');
  assert jsonb_array_length(page)=(select count(*) from pos_sales where license_id='00000000-0000-0000-0000-000000000001');
  assert page @> '[{"id":"loy-expiry-sale","loyalty_reward_status":"credited","loyalty_earned_amount":"3.000000"}]';
  assert page @> '[{"id":"loy-wallet-funding-main","loyalty_reward_status":"reversed","loyalty_earned_amount":"30.000000"}]';
  assert page @> '[{"loyalty_reward_status":"zero","loyalty_earned_amount":"0"}]';
  assert not page @> '[{"loyalty_reward_status":"conflict"}]';
  assert exists (select from jsonb_array_elements(page) r
    where not (r ? 'loyalty_reward_status' or r ? 'loyalty_earned_amount'));
  assert mine @> '[{"id":"loy-expiry-sale","loyalty_reward_status":"credited","loyalty_earned_amount":"3.000000"}]';
  assert not mine @> '[{"id":"loy-wallet-funding-main"}]';
  assert jsonb_array_length(mine)=1;
  assert not pg_temp.history('owner','00000000-0000-0000-0000-000000000002') @> '[{"id":"loy-expiry-sale"}]';
  begin
    perform pg_temp.history('mine');
    assert false;
  exception when raise_exception then assert sqlerrm='REPORT_SCOPE_DENIED'; end;
  begin
    perform pg_temp.history('denied',scope=>'mine');
    assert false;
  exception when raise_exception then assert sqlerrm='REPORTS_PERMISSION_DENIED'; end;
  assert not exists (select * from original except select oid,proacl,proowner,proconfig,prosecdef from pg_proc);
  assert not has_table_privilege('anon','private.pos_loyalty_entries','select');
  assert not has_table_privilege('authenticated','private.pos_loyalty_entries','select');

  -- Inject inconsistent receipts only inside the rollback-only synthetic fixture.
  create temporary table fixture_receipts as select * from public.pos_financial_operations;
  execute (select replace(pg_get_functiondef(oid),'public.pos_financial_operations','pg_temp.fixture_receipts')
    from original);
  update fixture_receipts set canonical_request =
    jsonb_set(canonical_request,'{sale,customer_id}','"other-customer"')
    where response_payload #>> '{sale,id}'='loy-expiry-sale';
  update fixture_receipts set response_payload =
    jsonb_set(response_payload,'{sale,id}','"loy-expiry-sale"')
    where response_payload #>> '{sale,id}'='loy-wallet-funding-main';
  update fixture_receipts set canonical_request =
    jsonb_set(canonical_request,'{sale,id}','"loy-expiry-sale"')
    where response_payload #>> '{sale,id}'='loy-eligibility-funding';
  update fixture_receipts set canonical_request = canonical_request #- '{sale,id}'
    where response_payload #>> '{loyalty,status}'='processed'
      and response_payload #> '{loyalty,earned_amount}'='0'::jsonb;
  page := pg_temp.history('owner');
  assert page @> '[{"id":"loy-eligibility-funding","loyalty_reward_status":"conflict"}]',
    'canonical sale mismatch';
  assert not page @> '[{"loyalty_reward_status":"zero"}]';
  assert exists (select from jsonb_array_elements(page) r join fixture_receipts o
    on r->>'id'=o.response_payload #>> '{sale,id}'
    where o.response_payload #> '{loyalty,earned_amount}'='0'::jsonb
      and r->>'loyalty_reward_status'='conflict'), 'missing canonical sale';
  assert page @> '[{"id":"loy-expiry-sale","loyalty_reward_status":"conflict"},
                   {"id":"loy-wallet-funding-main","loyalty_reward_status":"conflict"}]';
  assert not exists (select from jsonb_array_elements(page) r
    where r->>'loyalty_reward_status'='conflict' and r ? 'loyalty_earned_amount');
end;
$$;
rollback;
SQL
}

failed=0
for variant in LF CRLF missing-projection duplicate-projection missing-join duplicate-join missing-delegate duplicate-delegate; do
  if output=$(fixture_sql "$variant" | "$PSQL_BIN" -X -d "$PGDATABASE" -v ON_ERROR_STOP=1 -f /dev/stdin 2>&1); then
    if [[ $variant == LF || $variant == CRLF ]]; then
      echo "PASS $variant"
    else
      echo "FAIL $variant accepted"
      failed=1
    fi
  elif [[ $variant == missing-* || $variant == duplicate-* ]] &&
       grep -q 'ERROR:  SALES_HISTORY_RECEIPT_V2_ANCHOR_CHANGED$' <<<"$output"; then
    echo "PASS $variant rejected"
  else
    echo "FAIL $variant"
    echo "$output" >&2
    failed=1
  fi
done
exit "$failed"
