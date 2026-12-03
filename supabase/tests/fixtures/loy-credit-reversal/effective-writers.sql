-- Frozen catalog definitions from the 377-version QA baseline. Isolated fixture only.
set check_function_bodies = off;
CREATE OR REPLACE FUNCTION private.canonical_financial_request_v1(p_operation_type text, p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  v_request jsonb := coalesce(p_request, '{}'::jsonb);
  v_split_intent text;
  v_split_child_count integer;
  v_split_payer_count integer;
  v_split_payer jsonb;
  v_split_child jsonb;
  v_parent_order_version text;
  v_parent_order_version_at timestamptz;
  v_credit_payer_count integer := 0;
  v_credit_customer_id text;
  v_payer_customer_id text;
  v_customer_id_snake text;
  v_customer_id_camel text;
  v_child_customer_id text;
  v_child_sale_customer_id text;
begin
  if jsonb_typeof(v_request) <> 'object' then
    raise exception 'FINANCIAL_REQUEST_CONTRACT_INVALID' using errcode = 'P0001';
  end if;

  case p_operation_type
    when 'cash.open' then
      return jsonb_build_object('opening', jsonb_build_object(
        'opening_amount', coalesce(private.financial_decimal_v1(private.financial_first_nonblank_scalar_v1(v_request,array['opening_amount','montoInicial'])),'0'),
        'opening_counted_amount', private.financial_decimal_v1(private.financial_first_nonblank_scalar_v1(v_request,array['opening_counted_amount','montoContado','montoContadoInicial'])),
        'opening_suggested_amount', private.financial_decimal_v1(private.financial_first_nonblank_scalar_v1(v_request,array['opening_suggested_amount','montoSugerido'])),
        'opening_policy', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request,array['opening_policy','politicaApertura'])),
        'opening_origin', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request,array['opening_origin','origen'])),
        'is_auto_opening', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request,array['is_auto_opening','esAutoApertura'])),
        'responsible_name', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request,array['responsible_name','responsable']))
      ));
    when 'cash.movement' then
      return jsonb_build_object(
        'cash_session_id', v_request->>'cash_session_id',
        'type', v_request->>'type',
        'amount', private.financial_decimal_v1(v_request->'amount'),
        'concept', v_request->>'concept',
        'source', v_request->>'source',
        'reference_type', v_request->>'reference_type',
        'reference_id', v_request->>'reference_id'
      );
    when 'cash.adjust_initial_fund' then
      return jsonb_build_object(
        'cash_session_id', v_request->>'cash_session_id',
        'new_opening_amount', private.financial_decimal_v1(v_request->'new_opening_amount'),
        'reason', v_request->>'reason',
        'expected_version', private.financial_integer_v1(v_request->'expected_version')
      );
    when 'cash.close' then
      return jsonb_build_object(
        'cash_session_id', v_request->>'cash_session_id',
        'closing_counted_amount', private.financial_decimal_v1(private.financial_first_nonblank_scalar_v1(v_request,array['closing_counted_amount','countedAmount','montoFisicoTotal'])),
        'next_shift_fund', private.financial_decimal_v1(private.financial_first_nonblank_scalar_v1(v_request,array['next_shift_fund','nextShiftFund','montoFondoSiguienteTurno'])),
        'comments', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request,array['audit_comments','comments','comentarios'])),
        'expected_version', private.financial_integer_v1(v_request->'expected_version')
      );
    when 'cash.admin_close' then
      return jsonb_build_object(
        'cash_session_id', v_request->>'cash_session_id',
        'closing_mode', v_request->>'closing_mode',
        'counted_amount', private.financial_decimal_v1(v_request->'counted_amount'),
        'next_shift_fund', private.financial_decimal_v1(v_request->'next_shift_fund'),
        'reason_code', v_request->>'reason_code',
        'comments', v_request->>'comments',
        'expected_version', private.financial_integer_v1(v_request->'expected_version')
      );
    when 'sale.cashier', 'sale.cashier_inventory', 'sale.credit' then
      if jsonb_typeof(v_request->'sale') <> 'object'
         or jsonb_typeof(v_request->'items') <> 'array'
         or jsonb_typeof(v_request->'payments') <> 'array' then
        raise exception 'FINANCIAL_SALE_CONTRACT_INVALID' using errcode = 'P0001';
      end if;
      return jsonb_build_object(
        'sale', private.canonical_financial_sale_v1(p_operation_type, v_request->'sale'),
        'items', (
          select coalesce(jsonb_agg(private.canonical_financial_sale_item_v1(value) order by ordinality), '[]'::jsonb)
          from jsonb_array_elements(v_request->'items') with ordinality
        ),
        'payments', (
          select coalesce(jsonb_agg(private.canonical_financial_payment_v1(p_operation_type, value) order by ordinality), '[]'::jsonb)
          from jsonb_array_elements(v_request->'payments') with ordinality
        ),
        'cash_session_id', private.financial_text_v1(v_request->'cash_session_id'),
        'customer_id', private.financial_text_v1(v_request->'customer_id')
      ) || private.canonical_restaurant_settlement_v1(v_request);
    when 'sale.split' then
      v_split_intent := coalesce(
        private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request, array['split_intent','splitIntent'])),
        'by_items'
      );
      if v_split_intent not in ('by_items', 'equal_payment', 'custom_payment')
         or jsonb_typeof(v_request->'children') <> 'array' then
        raise exception 'FINANCIAL_SPLIT_CONTRACT_INVALID' using errcode = 'P0001';
      end if;
      v_split_child_count := jsonb_array_length(coalesce(v_request->'children', '[]'::jsonb));
      if (v_split_intent = 'by_items' and (v_split_child_count < 2 or v_split_child_count > 8))
         or (v_split_intent in ('equal_payment', 'custom_payment') and v_split_child_count <> 1) then
        raise exception 'FINANCIAL_SPLIT_CONTRACT_INVALID' using errcode = 'P0001';
      end if;
      v_parent_order_version := nullif(btrim(private.financial_text_v1(
        private.financial_first_nonblank_scalar_v1(v_request, array['parent_order_version','parentOrderVersion'])
      )), '');
      if v_split_intent in ('equal_payment', 'custom_payment') then
        if jsonb_typeof(coalesce(v_request->'split_payers', v_request->'splitPayers')) <> 'array' then
          raise exception 'FINANCIAL_SPLIT_PAYER_CONTRACT_INVALID' using errcode = 'P0001';
        end if;
        v_split_payer_count := jsonb_array_length(coalesce(v_request->'split_payers', v_request->'splitPayers'));
        if v_split_payer_count < 2 or v_split_payer_count > 8 then
          raise exception 'FINANCIAL_SPLIT_PAYER_CONTRACT_INVALID' using errcode = 'P0001';
        end if;
        if v_parent_order_version is null
           or v_parent_order_version !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?([zZ]|[+-][0-9]{2}:[0-9]{2})$' then
          raise exception 'RESTAURANT_ORDER_VERSION_CONFLICT' using errcode = 'P0001';
        end if;
        begin
          v_parent_order_version_at := v_parent_order_version::timestamptz;
        exception
          when invalid_text_representation or datetime_field_overflow or invalid_datetime_format then
            raise exception 'RESTAURANT_ORDER_VERSION_CONFLICT' using errcode = 'P0001';
        end;

        for v_split_payer in
          select value
            from jsonb_array_elements(coalesce(v_request->'split_payers', v_request->'splitPayers', '[]'::jsonb))
        loop
          if private.financial_payment_method_v1(
               'sale.credit',
               private.financial_text_v1(private.financial_first_nonblank_scalar_v1(
                 v_split_payer, array['payment_method','paymentMethod','method']
               ))
             ) in ('credit', 'mixed_credit') then
            v_customer_id_snake := nullif(btrim(v_split_payer->>'customer_id'), '');
            v_customer_id_camel := nullif(btrim(v_split_payer->>'customerId'), '');
            if v_customer_id_snake is not null
               and v_customer_id_camel is not null
               and v_customer_id_snake <> v_customer_id_camel then
              raise exception 'FINANCIAL_SPLIT_CREDIT_CUSTOMER_MISMATCH' using errcode = 'P0001';
            end if;
            v_payer_customer_id := coalesce(v_customer_id_snake, v_customer_id_camel);
            if v_payer_customer_id is null then
              raise exception 'FINANCIAL_SPLIT_CREDIT_PAYER_INVALID' using errcode = 'P0001';
            end if;
            v_credit_payer_count := v_credit_payer_count + 1;
            if v_credit_payer_count = 1 then
              v_credit_customer_id := v_payer_customer_id;
            end if;
          end if;
        end loop;

        if v_credit_payer_count > 1 then
          raise exception 'FINANCIAL_SPLIT_CREDIT_PAYER_INVALID' using errcode = 'P0001';
        end if;

        if v_credit_payer_count = 1 then
          for v_split_child in
            select value
              from jsonb_array_elements(coalesce(v_request->'children', '[]'::jsonb))
          loop
            v_customer_id_snake := nullif(btrim(v_split_child->>'customer_id'), '');
            v_customer_id_camel := nullif(btrim(v_split_child->>'customerId'), '');
            if v_customer_id_snake is not null
               and v_customer_id_camel is not null
               and v_customer_id_snake <> v_customer_id_camel then
              raise exception 'FINANCIAL_SPLIT_CREDIT_CUSTOMER_MISMATCH' using errcode = 'P0001';
            end if;
            v_child_customer_id := coalesce(v_customer_id_snake, v_customer_id_camel);

            v_customer_id_snake := nullif(btrim(v_split_child->'sale'->>'customer_id'), '');
            v_customer_id_camel := nullif(btrim(v_split_child->'sale'->>'customerId'), '');
            if v_customer_id_snake is not null
               and v_customer_id_camel is not null
               and v_customer_id_snake <> v_customer_id_camel then
              raise exception 'FINANCIAL_SPLIT_CREDIT_CUSTOMER_MISMATCH' using errcode = 'P0001';
            end if;
            v_child_sale_customer_id := coalesce(v_customer_id_snake, v_customer_id_camel);

            if (v_child_customer_id is not null and v_child_customer_id <> v_credit_customer_id)
               or (v_child_sale_customer_id is not null and v_child_sale_customer_id <> v_credit_customer_id) then
              raise exception 'FINANCIAL_SPLIT_CREDIT_CUSTOMER_MISMATCH' using errcode = 'P0001';
            end if;
          end loop;
        end if;
      end if;
      return jsonb_build_object(
        'parent_order_id', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request, array['parent_order_id','parentOrderId'])),
        'parent_order_version', case
          when v_split_intent in ('equal_payment', 'custom_payment') then v_parent_order_version
          else private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request, array['parent_order_version','parentOrderVersion']))
        end,
        'split_group_id', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request, array['split_group_id','splitGroupId'])),
        'cash_session_id', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request, array['cash_session_id','cashSessionId'])),
        'children', (
          select coalesce(jsonb_agg(
            jsonb_build_object(
              'label', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(value, array['label'])),
              'sale', private.canonical_financial_sale_v1(
                case
                  when private.financial_payment_method_v1(
                    'sale.credit',
                    lower(coalesce(value->'sale'->>'payment_method', value->'sale'->>'paymentMethod', ''))
                  ) in ('credit','mixed_credit')
                    then 'sale.credit'
                  when coalesce((value->'sale'->'metadata'->>'cloudInventoryEffects')::boolean, false)
                    then 'sale.cashier_inventory'
                  else 'sale.cashier'
                end,
                value->'sale'
              ) ||
                case
                  when v_split_intent in ('equal_payment', 'custom_payment') and v_credit_payer_count = 1
                    then jsonb_build_object('customer_id', v_credit_customer_id)
                  else '{}'::jsonb
                end,
              'items', (
                select coalesce(jsonb_agg(private.canonical_financial_sale_item_v1(item_value) order by item_ordinality), '[]'::jsonb)
                from jsonb_array_elements(coalesce(value->'items', '[]'::jsonb)) with ordinality as item_rows(item_value, item_ordinality)
              ),
              'payments', (
                select coalesce(jsonb_agg(
                  private.canonical_financial_payment_v1(
                    case
                      when private.financial_payment_method_v1(
                        'sale.credit',
                        lower(coalesce(value->'sale'->>'payment_method', value->'sale'->>'paymentMethod', ''))
                      ) in ('credit','mixed_credit')
                        then 'sale.credit'
                      when coalesce((value->'sale'->'metadata'->>'cloudInventoryEffects')::boolean, false)
                        then 'sale.cashier_inventory'
                      else 'sale.cashier'
                    end,
                    payment_value
                  ) order by payment_ordinality
                ), '[]'::jsonb)
                from jsonb_array_elements(coalesce(value->'payments', '[]'::jsonb)) with ordinality as payment_rows(payment_value, payment_ordinality)
              ),
              'customer_id', private.financial_text_v1(
                to_jsonb(
                  case
                    when v_split_intent in ('equal_payment', 'custom_payment') then coalesce(
                      nullif(btrim(value->>'customer_id'), ''),
                      nullif(btrim(value->>'customerId'), ''),
                      nullif(btrim(value->'sale'->>'customer_id'), ''),
                      nullif(btrim(value->'sale'->>'customerId'), ''),
                      case when v_credit_payer_count = 1 then v_credit_customer_id else null end
                    )
                    else coalesce(
                      nullif(btrim(value->>'customer_id'), ''),
                      nullif(btrim(value->'sale'->>'customer_id'), ''),
                      nullif(btrim(value->'sale'->>'customerId'), '')
                    )
                  end
                )
              )
            ) order by ordinality
          ), '[]'::jsonb)
          from jsonb_array_elements(v_request->'children') with ordinality
        )
      ) || case
        when v_split_intent in ('equal_payment', 'custom_payment') then jsonb_build_object(
          'split_intent', v_split_intent,
          'split_payers', (
            select coalesce(jsonb_agg(private.canonical_financial_split_payer_v1(value) order by ordinality), '[]'::jsonb)
            from jsonb_array_elements(coalesce(v_request->'split_payers', v_request->'splitPayers', '[]'::jsonb)) with ordinality
          )
        )
        else '{}'::jsonb
      end;
    when 'sale.layaway_complete' then
      if jsonb_typeof(v_request->'sale') <> 'object'
         or jsonb_typeof(v_request->'items') <> 'array'
         or jsonb_typeof(v_request->'payments') <> 'array' then
        raise exception 'FINANCIAL_LAYAWAY_CONTRACT_INVALID' using errcode = 'P0001';
      end if;
      return jsonb_build_object(
        'layaway_id', private.financial_text_v1(private.financial_first_nonblank_scalar_v1(v_request, array['layaway_id','layawayId'])),
        'sale', private.canonical_financial_sale_v1('sale.layaway_complete', v_request->'sale'),
        'items', (
          select coalesce(jsonb_agg(private.canonical_financial_sale_item_v1(value) order by ordinality), '[]'::jsonb)
          from jsonb_array_elements(v_request->'items') with ordinality
        ),
        'payments', (
          select coalesce(jsonb_agg(private.canonical_financial_payment_v1('sale.layaway_complete', value) order by ordinality), '[]'::jsonb)
          from jsonb_array_elements(v_request->'payments') with ordinality
        )
      );
    when 'sale.cancel' then
      return jsonb_build_object('sale_id', v_request->>'sale_id', 'reason', v_request->>'reason');
    else
      raise exception 'FINANCIAL_OPERATION_TYPE_UNSUPPORTED' using errcode = 'P0001';
  end case;
end;
$function$;

CREATE OR REPLACE FUNCTION private.pos_execute_financial_operation_core_v2(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text DEFAULT NULL::text, p_idempotency_key text DEFAULT NULL::text, p_request_hash text DEFAULT NULL::text, p_operation_type text DEFAULT NULL::text, p_request jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '45s'
 SET lock_timeout TO '20s'
AS $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_device_id uuid;
  v_actor_key text;
  v_canonical jsonb;
  v_execution jsonb;
  v_cash_station_id text;
  v_cash_session_id text;
  v_session_station_id text;
  v_operation public.pos_financial_operations;
  v_response jsonb;
  v_internal_idempotency_key text;
  v_requires_cash boolean := false;
  v_layaway_id text;
  v_payment_payload jsonb;
  v_rate_limit jsonb;
  v_restaurant_order_id text;
  v_restaurant_version text;
  v_restaurant_version_at timestamptz;
  v_restaurant_order public.pos_restaurant_orders;
  v_restaurant_row_exists boolean := false;
  v_restaurant_context_supplied boolean := false;
  v_is_restaurant_settlement boolean := false;
  v_sale_total numeric;
  v_restaurant_paid_sale_id text;
  v_restaurant_paid_folio text;
  v_restaurant_close_response jsonb;
  v_restaurant_payment_summary jsonb;
begin
  perform private.enter_restaurant_financial_transition_write_v1(p_license_key,p_device_fingerprint,p_security_token,p_staff_session_token,p_request);
  v_context := private.validate_pos_sync_context(
    p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token
  );
  v_license_id := (v_context->>'license_id')::uuid;
  v_device_id := nullif(v_context->>'device_id', '')::uuid;
  v_actor_key := private.resolve_cash_actor_key(v_context);

  if p_operation_type in ('layaway.create', 'layaway.payment', 'layaway.cancel', 'sale.layaway_complete') then
    v_rate_limit := public.enforce_pos_rpc_rate_limit_v2(
      p_license_key, p_device_fingerprint, p_staff_session_token,
      'pos_execute_financial_operation_v1.layaway', 'POS_WRITE',
      120, 600, 300, 'RPC_RATE_LIMITED',
      jsonb_build_object('operation_type', p_operation_type)
    );
    if coalesce((v_rate_limit->>'allowed')::boolean, false) is false then
      return public.build_pos_rpc_rate_limited_response(v_rate_limit);
    end if;
  end if;

  if p_operation_type in ('layaway.create', 'layaway.payment', 'layaway.cancel', 'sale.layaway_complete') then
    perform private.assert_cloud_layaways_enabled(v_context);
    perform private.assert_pos_permission(v_context, 'pos');
    if p_operation_type = 'layaway.cancel' then
      perform private.assert_pos_permission(v_context, 'refunds');
    end if;
  end if;

  -- Canonicalize first so restaurant settlement takes its shared lock before
  -- the cash-session row and the financial-operation ledger.
  if p_operation_type in ('sale.cashier', 'sale.cashier_inventory', 'sale.credit', 'sale.split') then
    v_canonical := private.canonical_financial_request_v1(p_operation_type, p_request);
    v_execution := private.financial_execution_request_v1(p_request);

    if p_operation_type = 'sale.split' then
      v_restaurant_order_id := nullif(btrim(v_execution->>'parent_order_id'), '');
      v_restaurant_version := nullif(btrim(v_canonical->>'parent_order_version'), '');
    else
      v_restaurant_order_id := coalesce(
        nullif(btrim(v_execution->'sale'->>'id'), ''),
        nullif(btrim(v_execution->'sale'->>'cloud_sale_id'), ''),
        nullif(btrim(v_execution->'sale'->>'cloudSaleId'), '')
      );
      if exists (
        select 1 from public.pos_restaurant_orders o
        where o.license_id = v_license_id
          and o.local_order_id = coalesce(
            nullif(btrim(v_execution->'sale'->>'local_sale_id'), ''),
            nullif(btrim(v_execution->'sale'->>'localSaleId'), '')
          )
          and o.local_order_id is distinct from v_restaurant_order_id
      ) then
        raise exception 'RESTAURANT_ORDER_CONTEXT_MISMATCH' using errcode = 'P0001';
      end if;
      v_restaurant_context_supplied := p_request ? 'restaurant_settlement';
      if v_restaurant_context_supplied then
        if v_restaurant_order_id is distinct from nullif(btrim(v_canonical #>> '{restaurant_settlement,parent_order_id}'), '') then
          raise exception 'RESTAURANT_ORDER_CONTEXT_MISMATCH' using errcode = 'P0001';
        end if;
        v_restaurant_version := nullif(btrim(v_canonical #>> '{restaurant_settlement,parent_order_version}'), '');
      end if;
    end if;

    if v_restaurant_order_id is not null then
      select exists (
        select 1 from public.pos_restaurant_orders o
         where o.license_id = v_license_id
           and o.local_order_id = v_restaurant_order_id
      ) into v_restaurant_row_exists;

      if p_operation_type = 'sale.split' or v_restaurant_context_supplied or v_restaurant_row_exists then
        v_restaurant_order := private.lock_restaurant_order_settlement_v1(v_license_id, v_restaurant_order_id);
        if v_restaurant_order.id is null then
          raise exception 'RESTAURANT_ORDER_NOT_FOUND' using errcode = 'P0001';
        end if;
        v_is_restaurant_settlement := true;
      end if;
    elsif p_operation_type = 'sale.split' or v_restaurant_context_supplied then
      raise exception 'RESTAURANT_PARENT_ORDER_REQUIRED' using errcode = 'P0001';
    end if;
  end if;

  if p_operation_type in ('sale.cashier', 'sale.cashier_inventory', 'sale.credit', 'sale.split') then
    v_cash_session_id := nullif(btrim(coalesce(p_request->>'cash_session_id', p_request->>'cashSessionId')), '');
    if v_cash_session_id is null then
      raise exception 'FINANCIAL_CASH_SESSION_ID_REQUIRED' using errcode = 'P0001';
    end if;
    v_cash_station_id := private.resolve_financial_cash_station_v1(v_license_id, v_device_id);
    select s.cash_station_id into v_session_station_id
      from public.pos_cash_sessions s
     where s.license_id = v_license_id and s.id = v_cash_session_id and s.deleted_at is null
     for update;
    if not found then
      raise exception 'CASH_SESSION_NOT_FOUND' using errcode = 'P0001';
    end if;
    if v_session_station_id is null then
      raise exception 'CASH_STATION_UNRESOLVED' using errcode = 'P0001';
    end if;
    if v_session_station_id is distinct from v_cash_station_id then
      raise exception 'CASH_SESSION_STATION_MISMATCH' using errcode = 'P0001';
    end if;
  end if;

  if p_operation_type in ('layaway.create', 'layaway.payment', 'layaway.cancel') then
    v_cash_station_id := private.resolve_financial_cash_station_v1(v_license_id, v_device_id);
    v_cash_session_id := private.layaway_request_cash_session_id_v1(p_request);
    if p_operation_type = 'layaway.payment' then
      v_requires_cash := true;
    elsif p_operation_type = 'layaway.create' then
      v_payment_payload := private.layaway_payment_payload_v1(p_request);
      v_requires_cash := coalesce(private.layaway_request_numeric_v1(v_payment_payload, array['amount', 'total'], 0), 0) > 0;
    else
      v_layaway_id := private.layaway_request_id_v1(p_request);
      v_requires_cash := not private.layaway_request_bool_v1(p_request, array['retain_money', 'retainMoney', 'retained_money'])
        and exists (
          select 1 from public.pos_layaways l
           where l.license_id = v_license_id and l.id = v_layaway_id and l.paid_amount > 0
        );
    end if;

    if v_requires_cash and v_cash_session_id is null then
      raise exception 'FINANCIAL_CASH_SESSION_ID_REQUIRED' using errcode = 'P0001';
    end if;
    if v_cash_session_id is not null then
      select s.cash_station_id into v_session_station_id
        from public.pos_cash_sessions s
       where s.license_id = v_license_id and s.id = v_cash_session_id and s.deleted_at is null
       for update;
      if not found then
        raise exception 'CASH_SESSION_NOT_FOUND' using errcode = 'P0001';
      end if;
      if v_session_station_id is null then
        raise exception 'CASH_STATION_UNRESOLVED' using errcode = 'P0001';
      end if;
      if v_session_station_id is distinct from v_cash_station_id then
        raise exception 'CASH_SESSION_STATION_MISMATCH' using errcode = 'P0001';
      end if;
      if (select actor_key from public.pos_cash_sessions where license_id = v_license_id and id = v_cash_session_id) is distinct from v_actor_key then
        raise exception 'CASH_SESSION_FORBIDDEN' using errcode = 'P0001';
      end if;
    end if;
  end if;

  if p_operation_type in ('cash.open', 'sale.layaway_complete') then
    v_cash_station_id := private.resolve_financial_cash_station_v1(v_license_id, v_device_id);
  end if;

  if p_operation_type in ('layaway.create', 'layaway.payment', 'layaway.cancel') then
    v_canonical := private.canonical_layaway_request_v1(p_operation_type, p_request);
    v_execution := private.layaway_execution_request_v1(p_request);
  else
    v_canonical := private.canonical_financial_request_v1(p_operation_type, p_request);
    v_execution := private.financial_execution_request_v1(p_request);
  end if;

  v_operation := private.reserve_financial_operation_v1(
    v_license_id, p_idempotency_key, p_request_hash,
    p_operation_type, v_canonical, v_actor_key, v_device_id,
    v_canonical->>'cash_session_id', v_cash_station_id
  );
  if v_operation.status = 'completed' then
    return private.public_financial_response_v1(
      p_operation_type,
      v_operation.response_payload,
      p_idempotency_key,
      v_operation.legacy_idempotency_key
    );
  end if;
  -- Completed K/H receipt recovery already returned above, after origin/hash checks.
  -- The cash-session row was locked earlier; new layaway effects still need it open.
  if p_operation_type in ('layaway.create', 'layaway.payment', 'layaway.cancel')
     and v_cash_session_id is not null
     and (select status from public.pos_cash_sessions where license_id = v_license_id and id = v_cash_session_id) <> 'open' then
    raise exception 'CASH_SESSION_NOT_OPEN' using errcode = 'P0001';
  end if;

  v_internal_idempotency_key := v_operation.legacy_idempotency_key;

  -- Completed K/H retries returned above. Validate new attempts before sale effects.
  if v_is_restaurant_settlement then
    if v_restaurant_order.deleted_at is not null or v_restaurant_order.archived_at is not null or v_restaurant_order.checkout_closed_at is not null then
      raise exception 'RESTAURANT_ORDER_NOT_ACTIVE' using errcode = 'P0001';
    end if;
    if v_restaurant_order.status = 'cancelled' or v_restaurant_order.cancelled_at is not null then
      raise exception 'RESTAURANT_ORDER_ALREADY_CANCELLED' using errcode = 'P0001';
    end if;
    if lower(coalesce(v_restaurant_order.payment_status, 'unpaid')) = 'paid' then
      raise exception 'RESTAURANT_ORDER_ALREADY_PAID' using errcode = 'P0001';
    end if;
    if lower(coalesce(v_restaurant_order.payment_status, 'unpaid')) <> 'unpaid'
       or v_restaurant_order.status not in ('pending', 'preparing', 'ready', 'delivered')
       or v_restaurant_order.fulfillment_status not in ('pending', 'preparing', 'ready', 'delivered') then
      raise exception 'RESTAURANT_ORDER_NOT_ACTIVE' using errcode = 'P0001';
    end if;
    if v_restaurant_version is not null then
      begin
        v_restaurant_version_at := v_restaurant_version::timestamptz;
      exception
        when invalid_text_representation or datetime_field_overflow or invalid_datetime_format then
          raise exception 'RESTAURANT_ORDER_VERSION_CONFLICT' using errcode = 'P0001';
      end;
      if v_restaurant_order.updated_at is distinct from v_restaurant_version_at then
        raise exception 'RESTAURANT_ORDER_VERSION_CONFLICT' using errcode = 'P0001';
      end if;
    end if;

    if p_operation_type in ('sale.cashier', 'sale.cashier_inventory', 'sale.credit') then
      begin
        v_sale_total := nullif(v_canonical #>> '{sale,total}', '')::numeric;
      exception when invalid_text_representation or numeric_value_out_of_range then
        raise exception 'RESTAURANT_SETTLEMENT_TOTAL_MISMATCH' using errcode = 'P0001';
      end;
      if v_sale_total is null or round(v_sale_total, 2) <> round(coalesce(v_restaurant_order.total, 0), 2) then
        raise exception 'RESTAURANT_SETTLEMENT_TOTAL_MISMATCH' using errcode = 'P0001';
      end if;
    end if;
  end if;

  -- A legacy normal checkout may have committed its sale before the separate
  -- restaurant close. A new key must never settle that parent again.
  if v_is_restaurant_settlement and exists (
    select 1 from public.pos_sales s
    where s.license_id = v_license_id
      and (s.id = v_restaurant_order_id or s.local_sale_id = v_restaurant_order_id)
  ) then
    raise exception 'RESTAURANT_ORDER_SALE_RECONCILIATION_REQUIRED' using errcode = 'P0001';
  end if;

  case p_operation_type
    when 'cash.open' then
      v_response := public.pos_open_cash_session(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution, v_internal_idempotency_key
      );
    when 'cash.movement' then
      v_response := public.pos_register_cash_movement(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution->>'cash_session_id', v_execution->>'type', (v_execution->>'amount')::numeric,
        v_execution->>'concept', v_internal_idempotency_key,
        jsonb_strip_nulls(jsonb_build_object(
          'source', v_execution->>'source', 'reference_type', v_execution->>'reference_type',
          'reference_id', v_execution->>'reference_id'
        ))
      );
    when 'cash.adjust_initial_fund' then
      v_response := public.pos_adjust_initial_cash_fund(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution->>'cash_session_id', (v_execution->>'new_opening_amount')::numeric,
        v_execution->>'reason', (v_execution->>'expected_version')::integer,
        v_internal_idempotency_key
      );
    when 'cash.close' then
      v_response := public.pos_close_cash_session(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution->>'cash_session_id', v_execution, (v_execution->>'expected_version')::integer,
        v_internal_idempotency_key
      );
    when 'cash.admin_close' then
      v_response := public.pos_admin_close_cash_session(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution->>'cash_session_id', v_execution->>'closing_mode',
        (v_execution->>'counted_amount')::numeric, (v_execution->>'next_shift_fund')::numeric,
        v_execution->>'reason_code', v_execution->>'comments',
        (v_execution->>'expected_version')::integer, v_internal_idempotency_key
      );
    when 'sale.cashier' then
      v_response := public.pos_create_cloud_sale_cashier(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution->'sale', v_execution->'items', v_execution->'payments',
        v_execution->>'cash_session_id', v_internal_idempotency_key
      );
    when 'sale.cashier_inventory' then
      v_response := public.pos_create_cloud_sale_cashier_inventory(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution->'sale', v_execution->'items', v_execution->'payments',
        v_execution->>'cash_session_id', v_internal_idempotency_key
      );
    when 'sale.credit' then
      v_response := private.pos_fin01_create_credit_rate_limited_v2(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution->'sale', v_execution->'items', v_execution->'payments',
        v_execution->>'cash_session_id', v_execution->>'customer_id', v_internal_idempotency_key
      );
    when 'sale.split' then
      v_response := private.execute_split_sale_financial_v1(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution, v_internal_idempotency_key
      );
    when 'sale.layaway_complete' then
      v_response := private.execute_layaway_completion_financial_v1(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution, p_idempotency_key
      );
    when 'sale.cancel' then
      v_response := private.pos_fin01_cancel_sale_rate_limited_v2(
        p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
        v_execution->>'sale_id', v_execution->>'reason', v_internal_idempotency_key
      );
    when 'layaway.create' then
      v_response := private.execute_layaway_create_financial_v1(
        v_context, v_execution, p_idempotency_key, p_request_hash, v_cash_station_id
      );
    when 'layaway.payment' then
      v_response := private.execute_layaway_payment_financial_v1(
        v_context, v_execution, p_idempotency_key, p_request_hash, v_cash_station_id
      );
    when 'layaway.cancel' then
      v_response := private.execute_layaway_cancel_financial_v1(
        v_context, v_execution, p_idempotency_key, p_request_hash, v_cash_station_id
      );
    else
      raise exception 'FINANCIAL_OPERATION_TYPE_UNSUPPORTED' using errcode = 'P0001';
  end case;

  if v_is_restaurant_settlement and p_operation_type in ('sale.cashier', 'sale.cashier_inventory', 'sale.credit') then
    if coalesce((v_response->>'success')::boolean, false) is not true then
      raise exception 'RESTAURANT_SETTLEMENT_SALE_NOT_CONFIRMED:%',
        coalesce(v_response->>'code', 'UNKNOWN') using errcode = 'P0001';
    end if;
    v_restaurant_paid_sale_id := nullif(btrim(coalesce(v_response->'sale'->>'id', v_response->'sale'->>'cloud_sale_id', v_response->'sale'->>'cloudSaleId')), '');
    v_restaurant_paid_folio := nullif(btrim(coalesce(v_response->'sale'->>'pos_folio', v_response->'sale'->>'folio')), '');
    if v_restaurant_paid_sale_id is null then
      raise exception 'RESTAURANT_SETTLEMENT_SALE_RESPONSE_INVALID' using errcode = 'P0001';
    end if;
    v_restaurant_payment_summary := jsonb_build_object('source', 'restaurant_normal_checkout', 'operation_type', p_operation_type, 'payment_method', v_canonical #>> '{sale,payment_method}', 'total', round(v_sale_total, 2), 'sourceMode', 'cloud_committed');
    v_restaurant_close_response := public.pos_close_restaurant_order_after_checkout_unlimited(
      p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token,
      v_restaurant_order_id, v_restaurant_paid_sale_id, v_restaurant_paid_folio,
      round(v_sale_total, 2), v_restaurant_payment_summary, v_internal_idempotency_key || ':restaurant-close'
    );
    if coalesce((v_restaurant_close_response->>'success')::boolean, false) is not true or coalesce((v_restaurant_close_response->>'found')::boolean, false) is not true then
      raise exception 'RESTAURANT_ORDER_CLOSE_NOT_CONFIRMED:%', coalesce(v_restaurant_close_response->>'code', 'UNKNOWN') using errcode = 'P0001';
    end if;
    v_response := v_response || jsonb_build_object('restaurant_settlement', jsonb_build_object('success', true, 'parent_order_id', v_restaurant_order_id, 'payment_status', 'paid', 'paid_sale_id', v_restaurant_paid_sale_id, 'paid_sale_folio', v_restaurant_paid_folio, 'total', round(v_sale_total, 2), 'status', v_restaurant_close_response #>> '{order,status}', 'fulfillment_status', v_restaurant_close_response #>> '{order,fulfillment_status}'));
  end if;

  v_response := private.public_financial_response_v1(
    p_operation_type, v_response, p_idempotency_key, v_internal_idempotency_key
  );
  perform private.complete_financial_operation_v1(v_license_id, p_idempotency_key, v_response);
  return v_response;
end;
$function$;

CREATE OR REPLACE FUNCTION private.pos_sale_to_jsonb(p_sale pos_sales)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select case
    when p_sale.id is null then null
    else jsonb_strip_nulls(
      to_jsonb(p_sale)
      ||
      case
        when p_sale.pos_folio is not null then '{}'::jsonb
        when lower(coalesce(p_sale.source_mode, '')) = 'cloud_committed'
             and lower(coalesce(p_sale.sales_channel, 'local')) <> 'ecommerce'
             and p_sale.folio_sequence is not null
        then jsonb_build_object(
          'pos_folio',
          private.format_pos_operational_folio_v1(p_sale.license_id, p_sale.folio_sequence)
        )
        else '{}'::jsonb
      end
    ) || case when p_sale.credit_effect_status = 'applied' then (
      select jsonb_build_object(
        'original_balance_due', p_sale.balance_due,
        'assigned_payments_total', coalesce((
          select sum((a->>'amount_applied')::numeric)
          from public.pos_customer_ledger l
          cross join lateral jsonb_array_elements(l.allocation_payload) a
          where l.license_id = p_sale.license_id and l.customer_id = p_sale.customer_id
            and l.deleted_at is null and l.type = 'PAYMENT' and l.amount < 0
            and l.metadata->>'sale_allocation_version' = '1'
            and a->>'sale_id' = p_sale.id
        ), 0),
        'credit_allocation_status', case when not base_valid then 'unreconciled_sale'
          when historical_unknown then 'historical_unallocated' else 'reconciled' end,
        'current_balance_due', case
          when p_sale.status = 'cancelled' or p_sale.cancelled_at is not null then 0
          when historical_unknown or not base_valid then null
          else greatest(p_sale.balance_due - coalesce((
            select sum((a->>'amount_applied')::numeric)
            from public.pos_customer_ledger l
            cross join lateral jsonb_array_elements(l.allocation_payload) a
            where l.license_id = p_sale.license_id and l.customer_id = p_sale.customer_id
              and l.deleted_at is null and l.type = 'PAYMENT' and l.amount < 0
              and l.metadata->>'sale_allocation_version' = '1'
              and a->>'sale_id' = p_sale.id
          ), 0), 0) end
      ) from (select exists (
        select 1 from public.pos_customer_ledger l
        where l.license_id = p_sale.license_id and l.customer_id = p_sale.customer_id
          and l.deleted_at is null and l.type = 'PAYMENT' and l.amount < 0
          and (l.sale_id is null or l.reference_type = 'customer')
          and (coalesce(l.metadata->>'sale_allocation_version', '') <> '1'
            or l.metadata->>'sale_allocation_status' = 'partial_unallocated')
      ) as historical_unknown,
      -- Validate the checkout base against its immutable ledger lineage too.
      p_sale.total::text not in ('NaN','Infinity','-Infinity')
      and p_sale.amount_paid::text not in ('NaN','Infinity','-Infinity')
      and p_sale.balance_due::text not in ('NaN','Infinity','-Infinity')
      and p_sale.balance_due = p_sale.total - p_sale.amount_paid and exists (
        select 1 from public.pos_customer_ledger l where l.license_id = p_sale.license_id
          and l.customer_id = p_sale.customer_id and l.sale_id = p_sale.id
          and l.id = p_sale.credit_ledger_charge_id and l.type = 'CHARGE'
          and l.amount = p_sale.total and l.deleted_at is null
      ) and (p_sale.amount_paid = 0 or exists (
        select 1 from public.pos_customer_ledger l where l.license_id = p_sale.license_id
          and l.customer_id = p_sale.customer_id and l.sale_id = p_sale.id
          and l.id = p_sale.credit_ledger_payment_id and l.type = 'PAYMENT'
          and l.amount = -p_sale.amount_paid and l.deleted_at is null
      )) as base_valid) h
    ) else '{}'::jsonb end
  end
$function$;

CREATE OR REPLACE FUNCTION public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(p_license_key text, p_device_fingerprint text, p_security_token text DEFAULT NULL::text, p_staff_session_token text DEFAULT NULL::text, p_sale_id text DEFAULT NULL::text, p_reason text DEFAULT NULL::text, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_device_id uuid;
  v_staff_user_id uuid;
  v_actor_key text;
  v_actor_name text;
  v_sale_id text := nullif(btrim(coalesce(p_sale_id, '')), '');
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_idempotency_key text;
  v_inserted_idem boolean;
  v_idem public.pos_idempotency_keys;

  v_sale public.pos_sales;
  v_sale_folio text;
  v_cancellation_id text;
  v_cancellation public.pos_sale_cancellations;
  v_event public.pos_sync_events;
  v_response jsonb;
  v_latest_change_seq bigint;
  v_now timestamptz := now();

  v_cash_original record;
  v_cash_reversal public.pos_cash_movements;
  v_cash_session public.pos_cash_sessions;
  v_cash_reversal_movements jsonb := '[]'::jsonb;
  v_cash_sessions_response jsonb := '[]'::jsonb;
  v_cash_session_ids text[] := array[]::text[];
  v_cash_reversal_amount numeric := 0;
  v_sale_cash_component numeric := 0;
  v_sale_non_cash_component numeric := 0;
  v_counter_cash_delta numeric := 0;

  v_inventory_original record;
  v_inventory_reversal public.pos_inventory_movements;
  v_product public.pos_products;
  v_batch public.pos_product_batches;
  v_previous_stock numeric;
  v_new_stock numeric;
  v_previous_batch_stock numeric;
  v_new_batch_stock numeric;
  v_product_version integer;
  v_batch_version integer;
  v_sale_item_version bigint;
  v_inventory_reversal_movements jsonb := '[]'::jsonb;
  v_inventory_reversal_quantity numeric := 0;
  v_inventory_movement_idem text;

  v_customer public.pos_customers;
  v_customer_after public.pos_customers;
  v_charge public.pos_customer_ledger;
  v_payment public.pos_customer_ledger;
  v_ledger_reversal public.pos_customer_ledger;
  v_ledger_reversals jsonb := '[]'::jsonb;
  v_credit_debt_before numeric := 0;
  v_credit_running_balance numeric := 0;
  v_credit_reversal_amount numeric := 0;
  v_payment_reversal_id text;
  v_charge_reversal_id text;

  v_cash_reversal_status text := 'not_required';
  v_inventory_reversal_status text := 'not_required';
  v_credit_reversal_status text := 'not_required';
  v_reversal_status text := 'applied';
  v_customer_payload jsonb := null;

  v_permissions jsonb;
  v_requires_specific_permission boolean := false;
  v_has_specific_permission boolean := false;
  v_has_global_permission boolean := false;
begin
  if v_sale_id is null then
    return jsonb_build_object('success', false, 'code', 'SALE_ID_REQUIRED', 'message', 'La venta a cancelar es obligatoria.');
  end if;

  if v_reason is null then
    return jsonb_build_object('success', false, 'code', 'CLOUD_SALE_CANCELLATION_REASON_REQUIRED', 'message', 'Indica el motivo de cancelacion.');
  end if;

  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_cloud_sales_cancellations_enabled(v_context);
  perform private.assert_pos_permission(v_context, 'pos');

  v_license_id := (v_context->>'license_id')::uuid;
  v_device_id := (v_context->>'device_id')::uuid;
  v_staff_user_id := nullif(v_context->>'staff_user_id', '')::uuid;
  v_actor_key := private.resolve_cash_actor_key(v_context);
  v_actor_name := private.resolve_cash_actor_name(v_context);
  v_permissions := coalesce(v_context->'staff_permissions', '{}'::jsonb);

  v_idempotency_key := coalesce(nullif(btrim(p_idempotency_key), ''), 'sales.cloud_cancel:' || v_sale_id || ':' || v_device_id::text);

  select * into v_idem
  from public.pos_idempotency_keys
  where license_id = v_license_id
    and idempotency_key = v_idempotency_key
  limit 1;

  if v_idem.status = 'completed' and v_idem.response_payload is not null then
    return v_idem.response_payload;
  elsif v_idem.status = 'processing' then
    return jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_PROCESSING',
      'message', 'La cancelacion ya esta en proceso. Evita presionar dos veces.',
      'idempotency_key', v_idempotency_key
    );
  end if;

  v_inserted_idem := private.insert_pos_idempotency_processing(
    v_license_id,
    v_idempotency_key,
    'sales.cloud_cancel',
    'sale',
    v_sale_id,
    md5(v_sale_id || ':' || v_reason)
  );

  if not v_inserted_idem then
    return jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_PROCESSING',
      'message', 'La cancelacion ya esta en proceso. Evita presionar dos veces.',
      'idempotency_key', v_idempotency_key
    );
  end if;

  select * into v_sale
  from public.pos_sales s
  where s.license_id = v_license_id
    and s.id = v_sale_id
  for update;

  if v_sale.id is null then
    delete from public.pos_idempotency_keys where license_id = v_license_id and idempotency_key = v_idempotency_key;
    return jsonb_build_object('success', false, 'code', 'SALE_NOT_FOUND', 'message', 'Venta no encontrada.');
  end if;

  if v_sale.source_mode <> 'cloud_committed' then
    delete from public.pos_idempotency_keys where license_id = v_license_id and idempotency_key = v_idempotency_key;
    return jsonb_build_object('success', false, 'code', 'SALE_NOT_CLOUD_COMMITTED', 'message', 'Esta venta no fue confirmada en cloud.');
  end if;

  if v_sale.status = 'cancelled' or v_sale.cancelled_at is not null then
    delete from public.pos_idempotency_keys where license_id = v_license_id and idempotency_key = v_idempotency_key;
    return jsonb_build_object('success', false, 'code', 'SALE_ALREADY_CANCELLED', 'message', 'La venta ya fue cancelada anteriormente.');
  end if;

  if v_sale.status <> 'closed' then
    delete from public.pos_idempotency_keys where license_id = v_license_id and idempotency_key = v_idempotency_key;
    return jsonb_build_object('success', false, 'code', 'SALE_NOT_CLOSED', 'message', 'Solo se pueden cancelar ventas cerradas.');
  end if;

  -- Permiso especifico opcional: si el staff trae la llave, debe venir true.
  if coalesce(v_context->>'device_role', 'staff') = 'staff' then
    v_requires_specific_permission := (v_permissions ? 'sales_cancellations') or (v_permissions ? 'cancel_sales');
    v_has_specific_permission := coalesce((v_permissions->>'sales_cancellations')::boolean, false)
      or coalesce((v_permissions->>'cancel_sales')::boolean, false);
    v_has_global_permission := coalesce((v_permissions->>'reports')::boolean, false)
      or coalesce((v_permissions->>'sales_cancellations_global')::boolean, false)
      or coalesce((v_permissions->>'all_sales')::boolean, false);

    if v_requires_specific_permission and not v_has_specific_permission then
      raise exception 'POS_PERMISSION_DENIED:sales_cancellations' using errcode = 'P0001';
    end if;

    if v_sale.staff_user_id is distinct from v_staff_user_id and not v_has_global_permission then
      raise exception 'SALE_CANCELLATION_FORBIDDEN' using errcode = 'P0001';
    end if;
  end if;

  v_sale_folio := coalesce(v_sale.cloud_folio, v_sale.folio, v_sale.local_folio, v_sale.id);
  v_cancellation_id := 'cancel_' || replace(gen_random_uuid()::text, '-', '');

  v_sale_cash_component := coalesce(nullif(v_sale.metadata #>> '{payment_summary,cash_component}', '')::numeric, 0);
  v_sale_non_cash_component := coalesce(nullif(v_sale.metadata #>> '{payment_summary,non_cash_component}', '')::numeric, 0);

  perform private.record_pos_sale_audit_event(
    v_license_id,
    v_sale.id,
    'sale.cancel_requested',
    v_device_id,
    v_staff_user_id,
    v_actor_name,
    jsonb_build_object(
      'sale_id', v_sale.id,
      'folio', v_sale_folio,
      'reason', v_reason,
      'cancellation_id', v_cancellation_id,
      'idempotency_key', v_idempotency_key,
      'actor', jsonb_build_object('actor_key', v_actor_key, 'actor_name', v_actor_name, 'device_id', v_device_id, 'staff_user_id', v_staff_user_id)
    )
  );

  -- 1) Crédito/ledger: se inserta reversa de pago primero para mantener balance_after no negativo.
  if coalesce(v_sale.credit_effect_status, 'not_applied') = 'applied'
     or v_sale.credit_ledger_charge_id is not null
     or v_sale.credit_ledger_payment_id is not null then
    perform private.assert_cloud_sales_credit_enabled(v_context);
    perform private.assert_pos_permission(v_context, 'customers');

    if v_sale.customer_id is null then
      raise exception 'CREDIT_SALE_CUSTOMER_REQUIRED' using errcode = 'P0001';
    end if;

    select * into v_customer
    from public.pos_customers c
    where c.license_id = v_license_id
      and c.id = v_sale.customer_id
    for update;

    if v_customer.id is null then
      raise exception 'CUSTOMER_NOT_FOUND' using errcode = 'P0001';
    end if;

    select * into v_charge
    from public.pos_customer_ledger l
    where l.license_id = v_license_id
      and l.deleted_at is null
      and (
        (v_sale.credit_ledger_charge_id is not null and l.id = v_sale.credit_ledger_charge_id)
        or (v_sale.credit_ledger_charge_id is null and l.sale_id = v_sale.id and l.type = 'CHARGE')
      )
    order by l.created_at asc
    limit 1
    for update;

    if v_charge.id is null then
      raise exception 'CREDIT_CHARGE_LEDGER_NOT_FOUND' using errcode = 'P0001';
    end if;

    select * into v_payment
    from public.pos_customer_ledger l
    where l.license_id = v_license_id
      and l.deleted_at is null
      and (
        (v_sale.credit_ledger_payment_id is not null and l.id = v_sale.credit_ledger_payment_id)
        or (v_sale.credit_ledger_payment_id is null and l.sale_id = v_sale.id and l.type = 'PAYMENT')
      )
    order by l.created_at asc
    limit 1
    for update;

    select coalesce(sum(l.amount), 0) into v_credit_debt_before
    from public.pos_customer_ledger l
    where l.license_id = v_license_id
      and l.customer_id = v_sale.customer_id
      and l.deleted_at is null;

    v_credit_running_balance := v_credit_debt_before;

    if v_payment.id is not null and v_payment.amount < 0 then
      v_credit_running_balance := v_credit_running_balance + abs(v_payment.amount);

      insert into public.pos_customer_ledger (
        id, license_id, customer_id, type, amount, balance_after, debt_cents_after,
        payment_method, note, cash_session_id, cash_movement_id,
        reference_type, reference_id, sale_id, sale_folio, allocation_payload,
        actor_device_id, actor_staff_user_id, actor_key, actor_name,
        idempotency_key, metadata
      ) values (
        'ldg_' || replace(gen_random_uuid()::text, '-', ''),
        v_license_id,
        v_sale.customer_id,
        'CANCEL_PAYMENT',
        abs(v_payment.amount),
        v_credit_running_balance,
        round(v_credit_running_balance * 100)::integer,
        v_payment.payment_method,
        'Reversa de abono inicial por cancelacion de venta ' || v_sale_folio,
        v_payment.cash_session_id,
        null,
        'sale_cancellation',
        v_cancellation_id,
        v_sale.id,
        v_sale_folio,
        jsonb_build_array(jsonb_build_object('reversal_of', v_payment.id, 'amount', abs(v_payment.amount))),
        v_device_id,
        v_staff_user_id,
        v_actor_key,
        v_actor_name,
        v_idempotency_key || ':credit_reversal_payment',
        coalesce(v_payment.metadata, '{}'::jsonb) || jsonb_build_object(
          'reversal', true,
          'reversal_of', v_payment.id,
          'sale_cancellation_id', v_cancellation_id,
          'original_sale_id', v_sale.id,
          'phase', 'fase6e_cloud_sale_cancellations'
        )
      ) returning * into v_ledger_reversal;

      v_payment_reversal_id := v_ledger_reversal.id;
      v_ledger_reversals := v_ledger_reversals || jsonb_build_array(private.pos_customer_ledger_to_jsonb(v_ledger_reversal));
      perform private.record_pos_sync_event(v_license_id, 'customer_ledger', v_ledger_reversal.id, 'create', v_device_id, v_staff_user_id, v_ledger_reversal.idempotency_key, jsonb_build_object('sale_id', v_sale.id, 'customer_id', v_sale.customer_id, 'reversal_of', v_payment.id, 'type', 'CANCEL_PAYMENT'), v_ledger_reversal.server_version);
    end if;

    v_credit_running_balance := v_credit_running_balance - abs(v_charge.amount);
    if v_credit_running_balance < -0.005 then
      raise exception 'CUSTOMER_DEBT_NEGATIVE_AFTER_CANCEL' using errcode = 'P0001';
    end if;
    v_credit_running_balance := greatest(v_credit_running_balance, 0);

    insert into public.pos_customer_ledger (
      id, license_id, customer_id, type, amount, balance_after, debt_cents_after,
      payment_method, note, cash_session_id, cash_movement_id,
      reference_type, reference_id, sale_id, sale_folio, allocation_payload,
      actor_device_id, actor_staff_user_id, actor_key, actor_name,
      idempotency_key, metadata
    ) values (
      'ldg_' || replace(gen_random_uuid()::text, '-', ''),
      v_license_id,
      v_sale.customer_id,
      'CANCEL_CHARGE',
      -abs(v_charge.amount),
      v_credit_running_balance,
      round(v_credit_running_balance * 100)::integer,
      null,
      'Reversa de cargo por cancelacion de venta ' || v_sale_folio,
      null,
      null,
      'sale_cancellation',
      v_cancellation_id,
      v_sale.id,
      v_sale_folio,
      jsonb_build_array(jsonb_build_object('reversal_of', v_charge.id, 'amount', -abs(v_charge.amount))),
      v_device_id,
      v_staff_user_id,
      v_actor_key,
      v_actor_name,
      v_idempotency_key || ':credit_reversal_charge',
      coalesce(v_charge.metadata, '{}'::jsonb) || jsonb_build_object(
        'reversal', true,
        'reversal_of', v_charge.id,
        'sale_cancellation_id', v_cancellation_id,
        'original_sale_id', v_sale.id,
        'phase', 'fase6e_cloud_sale_cancellations'
      )
    ) returning * into v_ledger_reversal;

    v_charge_reversal_id := v_ledger_reversal.id;
    v_ledger_reversals := v_ledger_reversals || jsonb_build_array(private.pos_customer_ledger_to_jsonb(v_ledger_reversal));
    perform private.record_pos_sync_event(v_license_id, 'customer_ledger', v_ledger_reversal.id, 'create', v_device_id, v_staff_user_id, v_ledger_reversal.idempotency_key, jsonb_build_object('sale_id', v_sale.id, 'customer_id', v_sale.customer_id, 'reversal_of', v_charge.id, 'type', 'CANCEL_CHARGE'), v_ledger_reversal.server_version);

    v_customer_after := private.recalculate_pos_customer_debt(v_license_id, v_sale.customer_id);
    v_customer_payload := private.pos_customer_to_jsonb(v_customer_after);
    v_credit_reversal_amount := greatest(abs(v_charge.amount) - coalesce(abs(v_payment.amount), 0), 0);
    v_credit_reversal_status := 'applied';

    perform private.record_pos_sync_event(v_license_id, 'customer', v_sale.customer_id, 'update', v_device_id, v_staff_user_id, v_idempotency_key, jsonb_build_object('sale_id', v_sale.id, 'reason', 'sale_cancelled_credit_reversed', 'debt_before', v_credit_debt_before, 'debt_after', v_customer_after.debt), v_customer_after.server_version);

    perform private.record_pos_sale_audit_event(
      v_license_id, v_sale.id, 'sale.credit_reversed', v_device_id, v_staff_user_id, v_actor_name,
      jsonb_build_object('sale_id', v_sale.id, 'folio', v_sale_folio, 'cancellation_id', v_cancellation_id, 'charge_ledger_id', v_charge.id, 'payment_ledger_id', v_payment.id, 'charge_reversal_id', v_charge_reversal_id, 'payment_reversal_id', v_payment_reversal_id, 'debt_before', v_credit_debt_before, 'debt_after', v_customer_after.debt, 'idempotency_key', v_idempotency_key)
    );

    perform private.record_pos_sale_audit_event(
      v_license_id, v_sale.id, 'sale.customer_debt_recalculated', v_device_id, v_staff_user_id, v_actor_name,
      jsonb_build_object('sale_id', v_sale.id, 'customer_id', v_sale.customer_id, 'debt_after', v_customer_after.debt, 'cancellation_id', v_cancellation_id)
    );
  end if;

  -- 2) Inventario/lotes: devolver stock con return_in, sin borrar sale_out.
  if coalesce(v_sale.inventory_effect_status, 'not_applied') = 'applied'
     or exists (
       select 1 from public.pos_inventory_movements im
       where im.license_id = v_license_id and im.sale_id = v_sale.id and im.movement_type = 'sale_out'
     ) then
    perform private.assert_cloud_sales_inventory_enabled(v_context);

    for v_inventory_original in
      select *
      from public.pos_inventory_movements im
      where im.license_id = v_license_id
        and im.sale_id = v_sale.id
        and im.movement_type = 'sale_out'
      order by im.created_at asc, im.id asc
    loop
      v_inventory_movement_idem := v_idempotency_key || ':inventory_reversal:' || v_inventory_original.id;

      if v_inventory_original.batch_id is null then
        select * into v_product
        from public.pos_products p
        where p.license_id = v_license_id
          and p.id = v_inventory_original.product_id
          and p.deleted_at is null
        for update;

        if v_product.id is null then
          raise exception 'PRODUCT_NOT_SYNCED_FOR_CLOUD_SALE:%', v_inventory_original.product_id using errcode = 'P0001';
        end if;

        v_previous_stock := coalesce(v_product.stock, 0);
        v_new_stock := v_previous_stock + coalesce(v_inventory_original.quantity, 0);

        update public.pos_products
        set stock = v_new_stock,
            updated_at = now(),
            server_version = server_version + 1,
            updated_by_device_id = v_device_id,
            updated_by_staff_user_id = v_staff_user_id,
            last_idempotency_key = v_inventory_movement_idem,
            metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('lastInventoryCancellationId', v_cancellation_id, 'lastInventoryReturnAt', now())
        where license_id = v_license_id
          and id = v_inventory_original.product_id
        returning stock, server_version into v_new_stock, v_product_version;

        v_inventory_reversal := private.record_pos_inventory_movement(
          v_license_id,
          v_inventory_original.product_id,
          null,
          v_sale.id,
          v_inventory_original.sale_item_id,
          'return_in',
          v_inventory_original.quantity,
          v_previous_stock,
          v_new_stock,
          null,
          null,
          v_inventory_original.unit_cost,
          'Cancelacion de venta cloud ' || v_sale_folio,
          'sale_cancellation',
          v_device_id,
          v_staff_user_id,
          v_actor_key,
          v_actor_name,
          v_inventory_movement_idem,
          coalesce(v_inventory_original.metadata, '{}'::jsonb) || jsonb_build_object('reversal', true, 'reversal_of', v_inventory_original.id, 'sale_cancellation_id', v_cancellation_id, 'phase', 'fase6e_cloud_sale_cancellations')
        );

        perform private.record_pos_sync_event(v_license_id, 'product', v_inventory_original.product_id, 'update', v_device_id, v_staff_user_id, v_inventory_movement_idem, jsonb_build_object('reason', 'sale_inventory_return_in', 'sale_id', v_sale.id, 'movement_id', v_inventory_reversal.id, 'cancellation_id', v_cancellation_id), v_product_version);
      else
        select * into v_batch
        from public.pos_product_batches b
        where b.license_id = v_license_id
          and b.id = v_inventory_original.batch_id
          and b.product_id = v_inventory_original.product_id
          and b.deleted_at is null
        for update;

        if v_batch.id is null then
          raise exception 'CLOUD_BATCH_NOT_AVAILABLE:%', v_inventory_original.batch_id using errcode = 'P0001';
        end if;

        select * into v_product
        from public.pos_products p
        where p.license_id = v_license_id
          and p.id = v_inventory_original.product_id
          and p.deleted_at is null
        for update;

        if v_product.id is null then
          raise exception 'PRODUCT_NOT_SYNCED_FOR_CLOUD_SALE:%', v_inventory_original.product_id using errcode = 'P0001';
        end if;

        v_previous_stock := coalesce(v_product.stock, 0);
        v_previous_batch_stock := coalesce(v_batch.stock, 0);
        v_new_batch_stock := v_previous_batch_stock + coalesce(v_inventory_original.quantity, 0);

        update public.pos_product_batches
        set stock = v_new_batch_stock,
            updated_at = now(),
            server_version = server_version + 1,
            updated_by_device_id = v_device_id,
            updated_by_staff_user_id = v_staff_user_id,
            last_idempotency_key = v_inventory_movement_idem,
            metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('lastInventoryCancellationId', v_cancellation_id, 'lastInventoryReturnAt', now())
        where license_id = v_license_id
          and id = v_inventory_original.batch_id
        returning stock, server_version into v_new_batch_stock, v_batch_version;

        select coalesce(sum(coalesce(b.stock, 0)) filter (where b.deleted_at is null and b.is_active is true), 0)
        into v_new_stock
        from public.pos_product_batches b
        where b.license_id = v_license_id
          and b.product_id = v_inventory_original.product_id;

        update public.pos_products
        set stock = coalesce(v_new_stock, 0),
            updated_at = now(),
            server_version = server_version + 1,
            updated_by_device_id = v_device_id,
            updated_by_staff_user_id = v_staff_user_id,
            last_idempotency_key = v_inventory_movement_idem,
            metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('lastInventoryCancellationId', v_cancellation_id, 'lastInventoryReturnAt', now())
        where license_id = v_license_id
          and id = v_inventory_original.product_id
        returning stock, server_version into v_new_stock, v_product_version;

        v_inventory_reversal := private.record_pos_inventory_movement(
          v_license_id,
          v_inventory_original.product_id,
          v_inventory_original.batch_id,
          v_sale.id,
          v_inventory_original.sale_item_id,
          'return_in',
          v_inventory_original.quantity,
          v_previous_stock,
          v_new_stock,
          v_previous_batch_stock,
          v_new_batch_stock,
          v_inventory_original.unit_cost,
          'Cancelacion de venta cloud ' || v_sale_folio,
          'sale_cancellation',
          v_device_id,
          v_staff_user_id,
          v_actor_key,
          v_actor_name,
          v_inventory_movement_idem,
          coalesce(v_inventory_original.metadata, '{}'::jsonb) || jsonb_build_object('reversal', true, 'reversal_of', v_inventory_original.id, 'sale_cancellation_id', v_cancellation_id, 'phase', 'fase6e_cloud_sale_cancellations')
        );

        perform private.record_pos_sync_event(v_license_id, 'product_batch', v_inventory_original.batch_id, 'update', v_device_id, v_staff_user_id, v_inventory_movement_idem, jsonb_build_object('reason', 'sale_inventory_return_in', 'sale_id', v_sale.id, 'product_id', v_inventory_original.product_id, 'movement_id', v_inventory_reversal.id, 'cancellation_id', v_cancellation_id), v_batch_version);
        perform private.record_pos_sync_event(v_license_id, 'product', v_inventory_original.product_id, 'update', v_device_id, v_staff_user_id, v_inventory_movement_idem, jsonb_build_object('reason', 'sale_inventory_return_in', 'sale_id', v_sale.id, 'batch_id', v_inventory_original.batch_id, 'movement_id', v_inventory_reversal.id, 'cancellation_id', v_cancellation_id), v_product_version);
      end if;

      v_inventory_reversal_movements := v_inventory_reversal_movements || jsonb_build_array(private.pos_inventory_movement_to_jsonb(v_inventory_reversal));
      v_inventory_reversal_quantity := v_inventory_reversal_quantity + coalesce(v_inventory_original.quantity, 0);

      update public.pos_sale_items
      set inventory_reversal_status = 'applied',
          metadata = coalesce(metadata, '{}'::jsonb)
            || jsonb_build_object(
              'inventoryReversalStatus', 'applied',
              'inventoryReversalMovementIds', coalesce(metadata->'inventoryReversalMovementIds', '[]'::jsonb) || jsonb_build_array(v_inventory_reversal.id),
              'saleCancellationId', v_cancellation_id
            ),
          server_version = server_version + 1
      where license_id = v_license_id
        and sale_id = v_sale.id
        and id = v_inventory_original.sale_item_id
      returning server_version into v_sale_item_version;

      perform private.record_pos_sync_event(v_license_id, 'sale_item', v_inventory_original.sale_item_id, 'update', v_device_id, v_staff_user_id, v_inventory_movement_idem, jsonb_build_object('sale_id', v_sale.id, 'reason', 'inventory_reversal_applied', 'movement_id', v_inventory_reversal.id, 'cancellation_id', v_cancellation_id), coalesce(v_sale_item_version, 1)::integer);
      perform private.record_pos_sync_event(v_license_id, 'inventory_movement', v_inventory_reversal.id, 'create', v_device_id, v_staff_user_id, v_inventory_movement_idem, jsonb_build_object('sale_id', v_sale.id, 'sale_item_id', v_inventory_original.sale_item_id, 'product_id', v_inventory_original.product_id, 'batch_id', v_inventory_original.batch_id, 'cancellation_id', v_cancellation_id), v_inventory_reversal.server_version::integer);

      perform private.record_pos_sale_audit_event(v_license_id, v_sale.id, 'sale.inventory_reversed', v_device_id, v_staff_user_id, v_actor_name, jsonb_build_object('sale_id', v_sale.id, 'folio', v_sale_folio, 'cancellation_id', v_cancellation_id, 'original_movement_id', v_inventory_original.id, 'reversal_movement_id', v_inventory_reversal.id, 'product_id', v_inventory_original.product_id, 'batch_id', v_inventory_original.batch_id, 'quantity', v_inventory_original.quantity, 'idempotency_key', v_inventory_movement_idem));
    end loop;

    v_inventory_reversal_status := case when v_inventory_reversal_quantity > 0 then 'applied' else 'not_required' end;
  end if;

  -- 3) Caja: movimientos compensatorios positivos + decremento de totales oficiales del turno.
  if v_sale.cash_session_id is not null
     or exists (
       select 1 from public.pos_cash_movements cm
       where cm.license_id = v_license_id and cm.sale_id = v_sale.id and cm.deleted_at is null
     ) then
    perform private.assert_cloud_cash_sync_enabled(v_context);

    for v_cash_original in
      select *
      from public.pos_cash_movements cm
      where cm.license_id = v_license_id
        and cm.sale_id = v_sale.id
        and cm.deleted_at is null
        and cm.type in ('venta', 'venta_efectivo', 'abono_cliente')
        and cm.source not in ('sale_cancellation', 'sale_credit_cancellation')
      order by cm.created_at asc, cm.id asc
    loop
      select * into v_cash_session
      from public.pos_cash_sessions s
      where s.license_id = v_license_id
        and s.id = v_cash_original.cash_session_id
        and s.deleted_at is null
      for update;

      if v_cash_session.id is null then
        raise exception 'CASH_SESSION_NOT_FOUND' using errcode = 'P0001';
      end if;

      insert into public.pos_cash_movements (
        id, license_id, cash_session_id, device_id, staff_user_id, actor_key,
        type, amount, concept, source, reference_type, reference_id, sale_id, customer_ledger_id,
        created_by_device_id, created_by_staff_user_id, actor_name, idempotency_key, metadata
      ) values (
        'mov_' || replace(gen_random_uuid()::text, '-', ''),
        v_license_id,
        v_cash_session.id,
        v_cash_session.device_id,
        v_cash_session.staff_user_id,
        v_cash_session.actor_key,
        case when v_cash_original.type = 'abono_cliente' then 'cancelacion_abono_inicial' else 'cancelacion_venta' end,
        abs(v_cash_original.amount),
        case when v_cash_original.type = 'abono_cliente'
          then 'Cancelacion de abono inicial venta ' || v_sale_folio
          else 'Cancelacion de venta ' || v_sale_folio
        end,
        case when v_cash_original.type = 'abono_cliente' then 'sale_credit_cancellation' else 'sale_cancellation' end,
        'sale_cancellation',
        v_cancellation_id,
        v_sale.id,
        coalesce(v_payment_reversal_id, v_cash_original.customer_ledger_id),
        v_device_id,
        v_staff_user_id,
        v_actor_name,
        v_idempotency_key || ':cash_reversal:' || v_cash_original.id,
        coalesce(v_cash_original.metadata, '{}'::jsonb) || jsonb_build_object(
          'reversal', true,
          'reversal_of', v_cash_original.id,
          'sale_cancellation_id', v_cancellation_id,
          'original_sale_id', v_sale.id,
          'phase', 'fase6e_cloud_sale_cancellations',
          'amount_sign', 'cash_out_compensation'
        )
      ) returning * into v_cash_reversal;

      if v_cash_original.type = 'abono_cliente' then
        update public.pos_cash_sessions s
        set customer_payments_total = greatest(coalesce(s.customer_payments_total, 0) - abs(v_cash_original.amount), 0),
            updated_at = now(),
            server_version = s.server_version + 1,
            last_idempotency_key = v_idempotency_key
        where s.license_id = v_license_id
          and s.id = v_cash_session.id
        returning * into v_cash_session;
      else
        update public.pos_cash_sessions s
        set cash_sales_total = greatest(coalesce(s.cash_sales_total, 0) - abs(v_cash_original.amount), 0),
            updated_at = now(),
            server_version = s.server_version + 1,
            last_idempotency_key = v_idempotency_key
        where s.license_id = v_license_id
          and s.id = v_cash_session.id
        returning * into v_cash_session;
      end if;

      v_cash_session := private.recalculate_pos_cash_session_totals(v_license_id, v_cash_session.id, false);
      v_cash_reversal_amount := v_cash_reversal_amount + abs(v_cash_original.amount);
      v_cash_reversal_movements := v_cash_reversal_movements || jsonb_build_array(private.pos_cash_movement_to_jsonb(v_cash_reversal));
      v_cash_session_ids := array_append(v_cash_session_ids, v_cash_session.id);

      update public.pos_sale_payments
      set reversal_status = 'applied',
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('reversalStatus', 'applied', 'cashReversalMovementId', v_cash_reversal.id, 'saleCancellationId', v_cancellation_id),
          server_version = server_version + 1
      where license_id = v_license_id
        and sale_id = v_sale.id
        and cash_movement_id = v_cash_original.id;

      perform private.record_pos_sync_event(v_license_id, 'cash_movement', v_cash_reversal.id, 'movement', v_device_id, v_staff_user_id, v_cash_reversal.idempotency_key, jsonb_build_object('sale_id', v_sale.id, 'cash_session_id', v_cash_session.id, 'source', v_cash_reversal.source, 'cancellation_id', v_cancellation_id, 'reversal_of', v_cash_original.id), v_cash_reversal.server_version);
      perform private.record_pos_sync_event(v_license_id, 'cash_session', v_cash_session.id, 'update', v_device_id, v_staff_user_id, v_idempotency_key, jsonb_build_object('sale_id', v_sale.id, 'reason', 'sale_cancelled_cash_reversed', 'cancellation_id', v_cancellation_id), v_cash_session.server_version);

      perform private.record_pos_sale_audit_event(v_license_id, v_sale.id, 'sale.cash_reversed', v_device_id, v_staff_user_id, v_actor_name, jsonb_build_object('sale_id', v_sale.id, 'folio', v_sale_folio, 'cancellation_id', v_cancellation_id, 'original_cash_movement_id', v_cash_original.id, 'cash_reversal_movement_id', v_cash_reversal.id, 'cash_session_id', v_cash_session.id, 'amount', abs(v_cash_original.amount), 'idempotency_key', v_cash_reversal.idempotency_key));
    end loop;

    -- Ajustar ventas brutas/netas del turno para ventas no fiadas. En venta fiada 6D solo se movió customer_payments_total si hubo abono efectivo.
    if coalesce(v_sale.credit_effect_status, 'not_applied') <> 'applied' and v_sale.cash_session_id is not null then
      select * into v_cash_session
      from public.pos_cash_sessions s
      where s.license_id = v_license_id
        and s.id = v_sale.cash_session_id
        and s.deleted_at is null
      for update;

      if v_cash_session.id is not null then
        v_counter_cash_delta := case when v_cash_reversal_amount = 0 then greatest(v_sale_cash_component, 0) else 0 end;

        update public.pos_cash_sessions s
        set sales_total = greatest(coalesce(s.sales_total, 0) - coalesce(v_sale.total, 0), 0),
            sales_count = greatest(coalesce(s.sales_count, 0) - 1, 0),
            cash_sales_total = greatest(coalesce(s.cash_sales_total, 0) - v_counter_cash_delta, 0),
            non_cash_sales_total = greatest(coalesce(s.non_cash_sales_total, 0) - greatest(v_sale_non_cash_component, 0), 0),
            updated_at = now(),
            server_version = s.server_version + 1,
            last_idempotency_key = v_idempotency_key
        where s.license_id = v_license_id
          and s.id = v_cash_session.id
        returning * into v_cash_session;

        v_cash_session := private.recalculate_pos_cash_session_totals(v_license_id, v_cash_session.id, false);
        v_cash_session_ids := array_append(v_cash_session_ids, v_cash_session.id);
        perform private.record_pos_sync_event(v_license_id, 'cash_session', v_cash_session.id, 'update', v_device_id, v_staff_user_id, v_idempotency_key, jsonb_build_object('sale_id', v_sale.id, 'reason', 'sale_cancelled_sales_totals_reversed', 'cancellation_id', v_cancellation_id), v_cash_session.server_version);
      end if;
    end if;

    v_cash_reversal_status := case when v_cash_reversal_amount > 0 then 'applied' else 'not_required' end;
  end if;

  -- 4) Registrar auditoría de cancelación y marcar venta cancelada al final.
  insert into public.pos_sale_cancellations (
    id, license_id, sale_id, sale_folio, reason, status,
    cash_reversal_status, inventory_reversal_status, credit_reversal_status,
    original_total, cash_reversal_amount, inventory_reversal_quantity, credit_reversal_amount,
    actor_device_id, actor_staff_user_id, actor_key, actor_name, idempotency_key, metadata, server_version
  ) values (
    v_cancellation_id,
    v_license_id,
    v_sale.id,
    v_sale_folio,
    v_reason,
    'completed',
    v_cash_reversal_status,
    v_inventory_reversal_status,
    v_credit_reversal_status,
    coalesce(v_sale.total, 0),
    v_cash_reversal_amount,
    v_inventory_reversal_quantity,
    v_credit_reversal_amount,
    v_device_id,
    v_staff_user_id,
    v_actor_key,
    v_actor_name,
    v_idempotency_key,
    jsonb_build_object(
      'phase', 'fase6e_cloud_sale_cancellations',
      'sale_id', v_sale.id,
      'folio', v_sale_folio,
      'cash_reversal_movements', v_cash_reversal_movements,
      'inventory_reversal_movements', v_inventory_reversal_movements,
      'ledger_reversals', v_ledger_reversals,
      'credit_debt_before', v_credit_debt_before,
      'customer_after', v_customer_payload
    ),
    1
  ) returning * into v_cancellation;

  update public.pos_sales
  set status = 'cancelled',
      fulfillment_status = 'cancelled',
      cancelled_at = v_now,
      cancel_reason = v_reason,
      cancelled_by_device_id = v_device_id,
      cancelled_by_staff_user_id = v_staff_user_id,
      cancellation_id = v_cancellation_id,
      cancellation_status = 'completed',
      reversal_status = v_reversal_status,
      cash_reversal_status = v_cash_reversal_status,
      inventory_reversal_status = v_inventory_reversal_status,
      credit_reversal_status = v_credit_reversal_status,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
        'cloudCancellation', jsonb_build_object(
          'id', v_cancellation_id,
          'status', 'completed',
          'reason', v_reason,
          'cancelledAt', v_now,
          'cashReversalStatus', v_cash_reversal_status,
          'inventoryReversalStatus', v_inventory_reversal_status,
          'creditReversalStatus', v_credit_reversal_status,
          'cashReversalAmount', v_cash_reversal_amount,
          'inventoryReversalQuantity', v_inventory_reversal_quantity,
          'creditReversalAmount', v_credit_reversal_amount,
          'idempotencyKey', v_idempotency_key
        )
      ),
      updated_at = now(),
      server_version = server_version + 1
  where license_id = v_license_id
    and id = v_sale.id
  returning * into v_sale;

  perform private.record_pos_sale_audit_event(
    v_license_id,
    v_sale.id,
    'sale.cancelled',
    v_device_id,
    v_staff_user_id,
    v_actor_name,
    jsonb_build_object(
      'sale_id', v_sale.id,
      'folio', v_sale_folio,
      'cancellation_id', v_cancellation_id,
      'reason', v_reason,
      'cash_reversal_status', v_cash_reversal_status,
      'inventory_reversal_status', v_inventory_reversal_status,
      'credit_reversal_status', v_credit_reversal_status,
      'idempotency_key', v_idempotency_key
    )
  );

  perform private.record_pos_sync_event(v_license_id, 'sale_cancellation', v_cancellation_id, 'create', v_device_id, v_staff_user_id, v_idempotency_key, jsonb_build_object('sale_id', v_sale.id, 'folio', v_sale_folio, 'reason', v_reason), v_cancellation.server_version::integer);

  v_event := private.record_pos_sync_event(v_license_id, 'sale', v_sale.id, 'cancel', v_device_id, v_staff_user_id, v_idempotency_key, jsonb_build_object('sale_id', v_sale.id, 'folio', v_sale_folio, 'cancellation_id', v_cancellation_id, 'status', v_sale.status, 'cash_reversal_status', v_cash_reversal_status, 'inventory_reversal_status', v_inventory_reversal_status, 'credit_reversal_status', v_credit_reversal_status), v_sale.server_version::integer);

  perform private.record_pos_sync_event(v_license_id, 'report', 'overview', 'update', v_device_id, v_staff_user_id, v_idempotency_key, jsonb_build_object('reason', 'sale_cloud_cancelled', 'sale_id', v_sale.id, 'cancellation_id', v_cancellation_id), 1);

  select coalesce(jsonb_agg(private.pos_cash_session_to_jsonb(s) order by s.updated_at desc), '[]'::jsonb)
  into v_cash_sessions_response
  from public.pos_cash_sessions s
  where s.license_id = v_license_id
    and s.id = any(v_cash_session_ids);

  select coalesce(max(change_seq), 0) into v_latest_change_seq
  from public.pos_sync_events
  where license_id = v_license_id;

  v_response := jsonb_build_object(
    'success', true,
    'sale', private.pos_sale_to_jsonb(v_sale),
    'cancellation', to_jsonb(v_cancellation),
    'cash_reversal_movements', v_cash_reversal_movements,
    'cash_sessions', v_cash_sessions_response,
    'inventory_reversal_movements', v_inventory_reversal_movements,
    'ledger_reversals', v_ledger_reversals,
    'customer', v_customer_payload,
    'event', to_jsonb(v_event),
    'server_version', v_sale.server_version,
    'change_seq', v_event.change_seq,
    'latest_change_seq', v_latest_change_seq,
    'idempotency_key', v_idempotency_key,
    'mode', 'cloud_sale_cancellation'
  );

  perform private.complete_pos_idempotency(v_license_id, v_idempotency_key, v_response);
  return v_response;
exception
  when unique_violation then
    raise exception 'SALE_CANCELLATION_DUPLICATE_OR_CONFLICT' using errcode = 'P0001';
end;
$function$;
CREATE OR REPLACE FUNCTION public.pos_record_customer_payment_unlimited(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text DEFAULT NULL::text, p_customer_id text DEFAULT NULL::text, p_amount numeric DEFAULT 0, p_payment_method text DEFAULT 'efectivo'::text, p_cash_session_id text DEFAULT NULL::text, p_note text DEFAULT NULL::text, p_allocations jsonb DEFAULT '[]'::jsonb, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_device_id uuid;
  v_staff_user_id uuid;
  v_actor_key text;
  v_actor_name text;
  v_customer public.pos_customers;
  v_customer_after public.pos_customers;
  v_session public.pos_cash_sessions;
  v_movement public.pos_cash_movements;
  v_ledger public.pos_customer_ledger;
  v_initial_ledger public.pos_customer_ledger;
  v_event public.pos_sync_events;
  v_response jsonb;
  v_idem public.pos_idempotency_keys;
  v_inserted_idem boolean;
  v_amount numeric := coalesce(p_amount, 0);
  v_payment_method text := lower(nullif(btrim(coalesce(p_payment_method, 'efectivo')), ''));
  v_is_cash boolean;
  v_current_debt numeric := 0;
  v_new_debt numeric := 0;
  v_allocations jsonb := '[]'::jsonb;
  v_initial_exists boolean := false;
  v_sale public.pos_sales;
  v_sale_json jsonb;
  v_item jsonb;
  v_sale_id text;
  v_applied numeric;
  v_balance numeric;
  v_remaining numeric := v_amount;
  v_seen text[] := array[]::text[];
  v_historical_unknown boolean;
  v_changed_sales jsonb := '[]'::jsonb;
begin
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_cloud_customer_credit_sync_enabled(v_context);
  perform private.assert_pos_permission(v_context, 'customers');

  v_license_id := (v_context->>'license_id')::uuid;
  v_device_id := (v_context->>'device_id')::uuid;
  v_staff_user_id := nullif(v_context->>'staff_user_id', '')::uuid;
  v_actor_key := private.resolve_cash_actor_key(v_context);
  v_actor_name := private.resolve_cash_actor_name(v_context);
  v_is_cash := v_payment_method in ('efectivo', 'cash');

  if p_customer_id is null or btrim(p_customer_id) = '' then
    raise exception 'CUSTOMER_ID_REQUIRED' using errcode = 'P0001';
  end if;
  if v_amount::text in ('NaN', 'Infinity', '-Infinity') or v_amount <= 0 or v_amount <> round(v_amount, 2) then
    raise exception 'CUSTOMER_PAYMENT_AMOUNT_INVALID' using errcode = 'P0001';
  end if;
  if v_payment_method is null then
    v_payment_method := 'efectivo';
    v_is_cash := true;
  end if;
  if v_is_cash then
    perform private.assert_cash_permission(v_context);
  end if;

  if nullif(btrim(p_idempotency_key), '') is null then
    raise exception 'IDEMPOTENCY_KEY_REQUIRED' using errcode = 'P0001';
  end if;

  v_inserted_idem := private.insert_pos_idempotency_processing(
    v_license_id,
    p_idempotency_key,
    'customer_credit.payment',
    'customer_ledger',
    null,
    null
  );

  if not v_inserted_idem then
    select * into v_idem
    from public.pos_idempotency_keys
    where license_id = v_license_id and idempotency_key = p_idempotency_key
    limit 1;

    if v_idem.status = 'completed' and v_idem.response_payload is not null then
      return v_idem.response_payload;
    end if;

    return jsonb_build_object('success', false, 'code', 'IDEMPOTENCY_PROCESSING', 'message', 'El abono ya esta en proceso.', 'idempotency_key', p_idempotency_key);
  end if;

  perform private.assert_customer_payment_permission(v_context);

  select * into v_customer
  from public.pos_customers c
  where c.license_id = v_license_id
    and c.id = p_customer_id
  for update;

  if v_customer.id is null then
    v_response := jsonb_build_object('success', false, 'code', 'CUSTOMER_NOT_FOUND', 'message', 'Cliente no encontrado.', 'idempotency_key', p_idempotency_key);
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  if v_customer.deleted_at is not null then
    v_response := jsonb_build_object('success', false, 'code', 'CUSTOMER_DELETED', 'message', 'El cliente fue eliminado.', 'customer', private.pos_customer_to_jsonb(v_customer), 'idempotency_key', p_idempotency_key);
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  select exists(
    select 1 from public.pos_customer_ledger l
    where l.license_id = v_license_id
      and l.customer_id = p_customer_id
      and l.deleted_at is null
  ) into v_initial_exists;

  if not v_initial_exists and coalesce(v_customer.debt, 0) > 0 then
    insert into public.pos_customer_ledger (
      id, license_id, customer_id, type, amount, balance_after, debt_cents_after,
      payment_method, note, reference_type, reference_id, actor_device_id,
      actor_staff_user_id, actor_name, idempotency_key, metadata
    ) values (
      'ldg_' || replace(gen_random_uuid()::text, '-', ''),
      v_license_id,
      p_customer_id,
      'INITIAL_BALANCE',
      v_customer.debt,
      v_customer.debt,
      round(v_customer.debt * 100)::integer,
      null,
      'Saldo inicial creado automaticamente al primer abono cloud.',
      'customer',
      p_customer_id,
      v_device_id,
      v_staff_user_id,
      v_actor_name,
      'customer_credit.initial_balance:auto:' || p_customer_id,
      jsonb_build_object('source', 'auto_initial_balance_before_payment')
    )
    on conflict (license_id, idempotency_key) where idempotency_key is not null do nothing
    returning * into v_initial_ledger;

    if v_initial_ledger.id is not null then
      perform private.record_pos_customer_credit_event(
        v_license_id,
        'customer_ledger',
        v_initial_ledger.id,
        'initial_balance',
        v_device_id,
        v_staff_user_id,
        v_initial_ledger.idempotency_key,
        jsonb_build_object('customer_id', p_customer_id),
        v_initial_ledger.server_version
      );
    end if;
  end if;

  select coalesce(sum(l.amount), 0)
  into v_current_debt
  from public.pos_customer_ledger l
  where l.license_id = v_license_id
    and l.customer_id = p_customer_id
    and l.deleted_at is null;

  if v_current_debt::text in ('NaN','Infinity','-Infinity') then
    raise exception 'CUSTOMER_DEBT_INVALID' using errcode = 'P0001';
  end if;

  if v_amount > v_current_debt then
    v_response := jsonb_build_object(
      'success', false,
      'code', 'PAYMENT_EXCEEDS_DEBT',
      'message', 'El abono excede la deuda actual.',
      'current_debt', v_current_debt,
      'idempotency_key', p_idempotency_key
    );
    perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
    return v_response;
  end if;

  if v_is_cash then
    if p_cash_session_id is null or btrim(p_cash_session_id) = '' then
      select * into v_session
      from public.pos_cash_sessions s
      where s.license_id = v_license_id
        and s.actor_key = v_actor_key
        and s.status = 'open'
        and s.deleted_at is null
      order by s.opened_at desc
      limit 1
      for update;
    else
      select * into v_session
      from public.pos_cash_sessions s
      where s.license_id = v_license_id
        and s.id = p_cash_session_id
        and s.deleted_at is null
      for update;
    end if;

    if v_session.id is null then
      v_response := jsonb_build_object('success', false, 'code', 'CASH_SESSION_REQUIRED', 'message', 'Debes abrir tu caja antes de registrar abonos.', 'idempotency_key', p_idempotency_key);
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
      return v_response;
    end if;

    if v_session.status <> 'open' then
      v_response := jsonb_build_object('success', false, 'code', 'CASH_SESSION_CLOSED', 'message', 'La caja ya no esta abierta.', 'cash_session', private.pos_cash_session_to_jsonb(v_session), 'idempotency_key', p_idempotency_key);
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
      return v_response;
    end if;

    if v_session.actor_key <> v_actor_key then
      v_response := jsonb_build_object('success', false, 'code', 'CASH_SESSION_NOT_OWNED_BY_ACTOR', 'message', 'El abono debe registrarse en la caja del actor actual.', 'cash_session', private.pos_cash_session_to_jsonb(v_session), 'idempotency_key', p_idempotency_key);
      perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
      return v_response;
    end if;
  end if;

  -- The customer row lock serializes payments with credit sales and cancellation.
  -- Do not lock sales in the opposite order to the existing cancellation core.
  if jsonb_typeof(coalesce(p_allocations, '[]'::jsonb)) <> 'array' then
    raise exception 'CUSTOMER_PAYMENT_ALLOCATIONS_INVALID' using errcode = 'P0001';
  end if;
  select exists (
    select 1 from public.pos_customer_ledger l
    where l.license_id = v_license_id and l.customer_id = p_customer_id
      and l.deleted_at is null and l.type = 'PAYMENT' and l.amount < 0
      and (l.sale_id is null or l.reference_type = 'customer')
      and (coalesce(l.metadata->>'sale_allocation_version', '') <> '1'
            or l.metadata->>'sale_allocation_status' = 'partial_unallocated')
  ) into v_historical_unknown;

  if jsonb_array_length(coalesce(p_allocations, '[]'::jsonb)) > 0 then
    if v_historical_unknown then
      raise exception 'CUSTOMER_SALE_BALANCES_UNRECONCILED' using errcode = 'P0001';
    end if;
    for v_item in select value from jsonb_array_elements(p_allocations) loop
      v_sale_id := nullif(btrim(coalesce(v_item->>'sale_id', v_item->>'saleId')), '');
      v_applied := coalesce(v_item->>'amount_applied', v_item->>'amountApplied')::numeric;
      if v_sale_id is null or v_sale_id = any(v_seen) or v_applied is null
         or v_applied::text in ('NaN','Infinity','-Infinity') or v_applied <= 0
         or v_applied <> round(v_applied, 2) then
        raise exception 'CUSTOMER_PAYMENT_ALLOCATION_INVALID' using errcode = 'P0001';
      end if;
      v_seen := array_append(v_seen, v_sale_id);
      select * into v_sale from public.pos_sales s
      where s.license_id = v_license_id and s.customer_id = p_customer_id
        and s.id = v_sale_id and s.deleted_at is null and s.status = 'closed'
        and s.cancelled_at is null and s.source_mode = 'cloud_committed'
        and s.credit_effect_status = 'applied';
      if v_sale.id is null then
        raise exception 'CUSTOMER_PAYMENT_SALE_NOT_ELIGIBLE' using errcode = 'P0001';
      end if;
      v_sale_json := private.pos_sale_to_jsonb(v_sale);
      v_balance := (v_sale_json->>'current_balance_due')::numeric;
      if v_balance is null or v_balance::text in ('NaN','Infinity','-Infinity') or v_applied > v_balance then
        raise exception 'CUSTOMER_PAYMENT_ALLOCATION_EXCEEDS_SALE' using errcode = 'P0001';
      end if;
      v_remaining := v_remaining - v_applied;
      v_allocations := v_allocations || jsonb_build_array(jsonb_build_object(
        'sale_id', v_sale.id, 'amount_applied', v_applied,
        'previous_sale_balance', v_balance, 'new_sale_balance', v_balance - v_applied));
    end loop;
    if v_remaining < 0 then
      raise exception 'CUSTOMER_PAYMENT_ALLOCATIONS_EXCEED_AMOUNT' using errcode = 'P0001';
    end if;
  elsif not v_historical_unknown then
    -- FIFO matches Local's timestamp ordering, with a deterministic ID tie-break.
    for v_sale in select s.* from public.pos_sales s
      where s.license_id = v_license_id and s.customer_id = p_customer_id
        and s.deleted_at is null and s.status = 'closed' and s.cancelled_at is null
        and s.source_mode = 'cloud_committed' and s.credit_effect_status = 'applied'
        and s.balance_due > 0
      order by s.sold_at asc, s.id asc
    loop
      exit when v_remaining <= 0;
      v_sale_json := private.pos_sale_to_jsonb(v_sale);
      v_balance := (v_sale_json->>'current_balance_due')::numeric;
      if v_balance is null or v_balance::text in ('NaN','Infinity','-Infinity') then
        raise exception 'CUSTOMER_PAYMENT_SALE_BALANCE_INVALID' using errcode = 'P0001';
      end if;
      v_applied := least(v_remaining, v_balance);
      if v_applied > 0 then
        v_allocations := v_allocations || jsonb_build_array(jsonb_build_object(
          'sale_id', v_sale.id, 'amount_applied', v_applied,
          'previous_sale_balance', v_balance, 'new_sale_balance', v_balance - v_applied));
        v_remaining := v_remaining - v_applied;
      end if;
    end loop;
  end if;
  v_new_debt := v_current_debt - v_amount;

  insert into public.pos_customer_ledger (
    id, license_id, customer_id, type, amount, balance_after, debt_cents_after,
    payment_method, note, cash_session_id, reference_type, reference_id, sale_id,
    allocation_payload, actor_device_id, actor_staff_user_id, actor_name,
    idempotency_key, metadata
  ) values (
    'ldg_' || replace(gen_random_uuid()::text, '-', ''),
    v_license_id,
    p_customer_id,
    'PAYMENT',
    -v_amount,
    v_new_debt,
    round(v_new_debt * 100)::integer,
    v_payment_method,
    nullif(btrim(coalesce(p_note, '')), ''),
    case when v_is_cash then v_session.id else null end,
    'customer',
    p_customer_id,
    null,
    v_allocations,
    v_device_id,
    v_staff_user_id,
    v_actor_name,
    p_idempotency_key,
    jsonb_build_object('source', 'pos_record_customer_payment', 'sale_allocation_version', 1,
      'unallocated_amount', v_remaining,
      'sale_allocation_status', case when v_historical_unknown then 'historical_unallocated'
        when v_remaining > 0 and jsonb_array_length(v_allocations) > 0 then 'partial_unallocated'
        when v_remaining > 0 then 'unallocated_balance' else 'applied' end)
  ) returning * into v_ledger;

  -- Publish changed sales through the existing sales snapshot/change machinery.
  -- Only projection version/timestamp change; no original money is overwritten.
  for v_item in
    select jsonb_build_object('sale_id', affected.id) from (
      select value->>'sale_id' as id from jsonb_array_elements(v_allocations)
      union
      select s.id from public.pos_sales s
      where v_ledger.metadata->>'sale_allocation_status' = 'partial_unallocated'
        and s.license_id = v_license_id and s.customer_id = p_customer_id
        and s.deleted_at is null and s.credit_effect_status = 'applied'
        and s.source_mode = 'cloud_committed'
    ) affected order by affected.id
  loop
    update public.pos_sales s set server_version = s.server_version + 1, updated_at = now()
      where s.license_id = v_license_id and s.id = v_item->>'sale_id'
      returning * into v_sale;
    v_changed_sales := v_changed_sales || jsonb_build_array(private.pos_sale_to_jsonb(v_sale));
    perform private.record_pos_sync_event(v_license_id, 'sale', v_sale.id, 'update',
      v_device_id, v_staff_user_id, p_idempotency_key,
      jsonb_build_object('customer_id', p_customer_id, 'reason', 'customer_payment_allocation', 'ledger_id', v_ledger.id),
      v_sale.server_version::integer);
  end loop;

  v_customer_after := private.recalculate_pos_customer_debt(v_license_id, p_customer_id);

  if v_is_cash then
    insert into public.pos_cash_movements (
      id, license_id, cash_session_id, device_id, staff_user_id, actor_key,
      type, amount, concept, source, reference_type, reference_id,
      created_by_device_id, created_by_staff_user_id, actor_name, idempotency_key, metadata
    ) values (
      'mov_' || replace(gen_random_uuid()::text, '-', ''),
      v_license_id,
      v_session.id,
      v_session.device_id,
      v_session.staff_user_id,
      v_session.actor_key,
      'abono_cliente',
      v_amount,
      'Abono de cliente: ' || v_customer.name,
      'customer_payment',
      'customer_ledger',
      v_ledger.id,
      v_device_id,
      v_staff_user_id,
      v_actor_name,
      p_idempotency_key,
      jsonb_build_object('customer_id', p_customer_id, 'customer_name', v_customer.name, 'ledger_id', v_ledger.id)
    ) returning * into v_movement;

    update public.pos_customer_ledger
    set cash_movement_id = v_movement.id
    where license_id = v_license_id and id = v_ledger.id
    returning * into v_ledger;

    update public.pos_cash_sessions s
    set customer_payments_total = coalesce(s.customer_payments_total, 0) + v_amount,
        updated_at = now(),
        server_version = s.server_version + 1
    where s.license_id = v_license_id and s.id = v_session.id
    returning * into v_session;

    v_session := private.recalculate_pos_cash_session_totals(v_license_id, v_session.id, false);
  end if;

  v_event := private.record_pos_customer_credit_event(
    v_license_id,
    'customer_ledger',
    v_ledger.id,
    'payment',
    v_device_id,
    v_staff_user_id,
    p_idempotency_key,
    jsonb_build_object('customer_id', p_customer_id, 'cash_session_id', v_session.id),
    v_ledger.server_version
  );

  perform private.record_pos_customer_credit_event(
    v_license_id,
    'customer',
    p_customer_id,
    'credit_update',
    v_device_id,
    v_staff_user_id,
    p_idempotency_key,
    jsonb_build_object('customer_id', p_customer_id, 'reason', 'customer_payment'),
    v_customer_after.server_version
  );

  if v_movement.id is not null then
    perform private.record_pos_customer_credit_event(
      v_license_id,
      'cash_movement',
      v_movement.id,
      'customer_payment',
      v_device_id,
      v_staff_user_id,
      p_idempotency_key,
      jsonb_build_object('cash_session_id', v_session.id, 'actor_key', v_session.actor_key, 'movement_type', 'abono_cliente'),
      v_movement.server_version
    );

    perform private.record_pos_customer_credit_event(
      v_license_id,
      'cash_session',
      v_session.id,
      'update',
      v_device_id,
      v_staff_user_id,
      p_idempotency_key,
      jsonb_build_object('cash_session_id', v_session.id, 'reason', 'customer_payment'),
      v_session.server_version
    );
  end if;

  v_response := jsonb_build_object(
    'success', true,
    'customer', private.pos_customer_to_jsonb(v_customer_after),
    'ledger_entry', private.pos_customer_ledger_to_jsonb(v_ledger),
    'cash_movement', case when v_movement.id is null then null else private.pos_cash_movement_to_jsonb(v_movement) end,
    'cash_session', case when v_session.id is null then null else private.pos_cash_session_to_jsonb(v_session) end,
    'sales', v_changed_sales,
    'sale_allocation_version', 1,
    'sale_allocation_status', v_ledger.metadata->>'sale_allocation_status',
    'unallocated_amount', v_remaining,
    'new_debt', v_customer_after.debt,
    'change_seq', v_event.change_seq,
    'receipt', jsonb_build_object(
      'customer_id', p_customer_id,
      'customer_name', v_customer.name,
      'amount', v_amount,
      'previous_debt', v_current_debt,
      'new_debt', v_customer_after.debt,
      'payment_method', v_payment_method,
      'cash_session_id', v_session.id,
      'ledger_id', v_ledger.id,
      'created_at', v_ledger.created_at,
      'actor_name', v_actor_name
    ),
    'idempotency_key', p_idempotency_key
  );

  perform private.complete_pos_idempotency(v_license_id, p_idempotency_key, v_response);
  return v_response;
end;
$function$
;
CREATE OR REPLACE FUNCTION public.pos_get_customer_credit_summary_unlimited(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text DEFAULT NULL::text, p_customer_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_context jsonb;
  v_license_id uuid;
  v_customer public.pos_customers;
  v_entries jsonb;
  v_total_paid numeric := 0;
  v_total_charged numeric := 0;
  v_last_payment jsonb := null;
  v_payload jsonb;
  v_sales jsonb;
  v_pending jsonb;
begin
  v_context := private.validate_pos_sync_context(p_license_key, p_device_fingerprint, p_security_token, p_staff_session_token);
  perform private.assert_cloud_customer_credit_sync_enabled(v_context);
  perform private.assert_pos_permission(v_context, 'customers');
  v_license_id := (v_context->>'license_id')::uuid;

  select * into v_customer from public.pos_customers c where c.license_id = v_license_id and c.id = p_customer_id for update;
  if v_customer.id is null then
    return jsonb_build_object('success', false, 'code', 'CUSTOMER_NOT_FOUND', 'message', 'Cliente no encontrado.');
  end if;

  select coalesce(jsonb_agg(private.pos_customer_ledger_to_jsonb(l) order by l.created_at desc), '[]'::jsonb)
  into v_entries
  from (
    select * from public.pos_customer_ledger l
    where l.license_id = v_license_id and l.customer_id = p_customer_id and l.deleted_at is null
    order by l.created_at desc
    limit 100
  ) l;

  select coalesce(sum(case when amount < 0 then abs(amount) else 0 end), 0),
         coalesce(sum(case when amount > 0 then amount else 0 end), 0)
  into v_total_paid, v_total_charged
  from public.pos_customer_ledger l
  where l.license_id = v_license_id and l.customer_id = p_customer_id and l.deleted_at is null;

  select private.pos_customer_ledger_to_jsonb(l) into v_last_payment
  from public.pos_customer_ledger l
  where l.license_id = v_license_id and l.customer_id = p_customer_id and l.type = 'PAYMENT' and l.deleted_at is null
  order by l.created_at desc
  limit 1;

  v_payload := jsonb_build_object(
    'success', true,
    'customer', private.pos_customer_to_jsonb(v_customer),
    'debt', v_customer.debt,
    'debt_cents', v_customer.debt_cents,
    'ledger_entries', v_entries,
    'pending_credit_sales', '[]'::jsonb,
    'total_paid', v_total_paid,
    'total_charged', v_total_charged,
    'last_payment', v_last_payment
  );
  if coalesce((v_payload->>'success')::boolean, false) then
    select coalesce(jsonb_agg(private.pos_sale_to_jsonb(s) order by s.sold_at, s.id), '[]'::jsonb)
      into v_sales from public.pos_sales s
      where s.license_id = v_license_id and s.customer_id = p_customer_id
        and s.deleted_at is null and s.source_mode = 'cloud_committed'
        and s.credit_effect_status = 'applied';
    select coalesce(jsonb_agg(value), '[]'::jsonb) into v_pending
      from jsonb_array_elements(v_sales)
      where value->>'status' = 'closed' and value->>'cancelled_at' is null
        and value->>'credit_allocation_status' = 'reconciled'
        and (value->>'current_balance_due')::numeric > 0;
    v_payload := v_payload || jsonb_build_object('credit_sales', v_sales,
      'pending_credit_sales', v_pending, 'sale_allocation_version', 1,
      'sale_balances_authoritative', true,
      'sale_allocation_status', case when exists (
        select 1 from jsonb_array_elements(v_sales) a where a->>'credit_allocation_status' = 'unreconciled_sale'
      ) then 'unreconciled_sale' when exists (
        select 1 from jsonb_array_elements(v_sales) a
        where a->>'credit_allocation_status' = 'historical_unallocated'
      ) then 'historical_unallocated' else 'reconciled' end);
  end if;
  return v_payload;
end;
$function$;
reset check_function_bodies;
