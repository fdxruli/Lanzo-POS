-- Read-only production probe for the S4.1 release.
with history as (
  select version, name, statements
  from supabase_migrations.schema_migrations
  where version not in ('20261230130000', '20261230133000', '20270101013000')
), catalog_release as (
  select version, name, statements
  from supabase_migrations.schema_migrations
  where version='20261230130000'
), candidate as (
  select version, name, statements
  from supabase_migrations.schema_migrations
  where version='20270101013000'
),
expected(signature,roles,body_hash,definer) as (values
  ('private.cloud_pos_sync_enabled(jsonb, jsonb)','-','1e32ce1215adf13c2135104d4420b32829663bd571044b47d508f51aa0e50bda','False'),
  ('private.validate_pos_sync_context(text, text, text, text)','-','97d7e70db3f6f81e4a53149937982a40325f34b957cdf4777ae847ec7a3aaaa3','True'),
  ('private.assert_pos_permission(jsonb, text)','-','6008e86943b41ba8208e0b6ffef991cbbe9fe872c90622bc6d3fe51d1816e3a3','False'),
  ('private.next_pos_change_seq()','-','87dca9585152be0b0c86f5ad7998314c45e256eddc23cd6c5d9d5b5ccba5eac4','False'),
  ('private.broadcast_pos_event(uuid, jsonb)','-','aaf40f5b235f63be8e5431888a75f1c6ec2dfde9c8d253d1b7a9e1a1884afe08','True'),
  ('private.pos_customer_to_jsonb(public.pos_customers)','-','986fe68c3cac686cab2adceb0f99ed18bbca1715830b46cf59b1a2671368fea8','False'),
  ('private.assert_cloud_pos_sync_enabled(jsonb)','-','6a61be08e1ad4d72c03e3a60730d4cf8d549986e803137d90e232a2b34bcbd08','False'),
  ('private.insert_pos_idempotency_processing(uuid, text, text, text, text, text)','-','f9e5ea835c4494a7c4bafbe6b47ef773dd47e3c812dce1c56cfbedc4d1220ee0','True'),
  ('private.complete_pos_idempotency(uuid, text, jsonb)','-','de074c65007d92eb25629a6a6e740f1f613a06624a2a25c8a7be4bcc1c102095','True'),
  ('private.touch_license_staff_session_seen(uuid, interval)','-','f99b740b2210860dea0b807617c1732e6fd41cbea52ccaac106605906eac8946','True'),
  ('private.has_pos_permission(jsonb, text)','-','035cb64579a768b2cf69498a60dd55e5a400778be1db4a822e0ed96025b440c4','False'),
  ('private.assert_cloud_products_sync_enabled(jsonb)','-','743e4c00906b138d2db54cf4a2e2575a830fbec019539aa48c0d75854111a849','False'),
  ('private.assert_cloud_cash_sync_enabled(jsonb)','-','0f77de9664ea71ed61fe2b4f9d76090747751d11784bcab446eee0696ba1e7c5','False'),
  ('private.assert_cash_permission(jsonb)','-','a2a3d6dcbf04f920bde2d3e637b16b835fb4f62d3a22bacf2e4b18c79f97dd44','False'),
  ('private.cash_audit_allowed(jsonb)','-','f63bb9619a17d78b6fa850c8186e1e00bd317390e51536e63ef759da8fe62a48','False'),
  ('private.resolve_cash_actor_key(jsonb)','-','d7d316b531c7d54c568c964832cafe6179724271b0794caf4611587f6c4a7e6a','False'),
  ('private.resolve_cash_actor_name(jsonb)','-','36fdc66b3d7e639545fb012ebc3744566adbb3ac0e6096c886493a35daa90890','False'),
  ('private.pos_cash_session_to_jsonb(public.pos_cash_sessions)','-','edb120b9d36fdd1043214c9a94a7310eded2071a86d126a2e020a83b95fbbfd5','False'),
  ('private.pos_cash_movement_to_jsonb(public.pos_cash_movements)','-','2c72b6272d539912c6f9c4ba0119069928951cd1f3170c864d1bafcccc970376','False'),
  ('private.recalculate_pos_cash_session_totals(uuid, text, boolean)','-','bb4b7a7bf24478263f7131982892644b35b3465c330f26facbd4a3271dfda170','True'),
  ('private.record_pos_cash_event(uuid, text, text, uuid, uuid, text, jsonb)','-','9f5cc1031b40abb3bbe7296f3b6096c581f91332402e43bfea29d6926a55b3bc','True'),
  ('public.pos_register_cash_movement_unlimited(text, text, text, text, text, text, numeric, text, text, jsonb)','S','7e5b4274953ab61a8e5ed3ea4b6889b46e5ed6e6455464eab450e03323094d4c','True'),
  ('public.pos_adjust_initial_cash_fund_unlimited(text, text, text, text, text, numeric, text, integer, text)','S','91ce02b9e34a73cd420378fc36efed6b8e59490a0c5961377ada5470d1b35147','True'),
  ('public.pos_close_cash_session_unlimited(text, text, text, text, text, jsonb, integer, text)','S','15262172643ea536c63757de008725ecc0f20bf07ec3a43a3a6c795dc7f2a4ff','True'),
  ('private.assert_cloud_customer_credit_sync_enabled(jsonb)','-','728de3fa3f76718b0449e262c0b52c92adf8ebcad839db521bb170016f79de8b','False'),
  ('private.pos_customer_ledger_to_jsonb(public.pos_customer_ledger)','-','cc7d777787e224383b021ede16426b3a4fff6e65b6c2aca12f6638d3fa3f3eae','False'),
  ('private.recalculate_pos_customer_debt(uuid, text)','-','d989debd375110211376bf27886805146796d8f7259889d107bad24a83b2455a','True'),
  ('private.record_pos_customer_credit_event(uuid, text, text, text, uuid, uuid, text, jsonb, integer)','-','11e4c5c627f401ffc0214ad18879a1f19d5e6357d9fe73eee344854945d467cb','True'),
  ('private.pos_sale_jsonb_text(jsonb, text[], text)','-','49a8f7108294ff211df84415d6ad84c0ddaa9c8498043b8296bcee3208c67791','False'),
  ('private.pos_sale_jsonb_numeric(jsonb, text[], numeric)','-','6992e9aa849642aa0f130fa949078a6895ccb39b2b59f13fe9f6426f3b1861aa','False'),
  ('private.assert_cloud_sales_sync_base_enabled(jsonb)','-','305da66889f7db72352896dc1fd6f996aeb27976149e91faff7d3c3a9ec8c534','False'),
  ('private.normalize_pos_sale_status(text)','-','fc55c99345214bda4aad8b8d97642115ad78906df97ae3c68a523edf85cc4934','False'),
  ('private.validate_pos_sale_shadow_payload(jsonb, jsonb, jsonb)','-','067a9e4d338fcb097f0c4652d744fe5eb2bb0f0fe679f2e55c15aeedd271dd27','False'),
  ('private.pos_sale_to_jsonb(public.pos_sales)','-','06345354dd1b1ccf2e0d270049d62b93ba90c030abdf5595f3fb04cfa0e7014f','False'),
  ('private.pos_sale_item_to_jsonb(public.pos_sale_items)','-','03596f54708fd80b049abb95a4c3ff6ce7ce5b8b395c5d4331ff3c55932e0f1b','False'),
  ('private.pos_sale_payment_to_jsonb(public.pos_sale_payments)','-','a781c9570818b430cddc5489f18c10df9139d657be4bc6d7ffe4920235f01062','False'),
  ('private.record_pos_sale_audit_event(uuid, text, text, uuid, uuid, text, jsonb)','-','5a10e0b01c711a25ef96ccfd6c6adb845df15b11945537dc07cf2313ac170682','True'),
  ('public.pos_upsert_sale_shadow_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text)','S','c38167bb8151322609bac312c9d96359618e521fd2e396990345dbd5800f84e2','True'),
  ('private.assert_cloud_sales_cashier_enabled(jsonb)','-','6a898c2f1e092e9245eaeabc0d19a737b2bb22112362b0e0e6050c375953e306','False'),
  ('private.normalize_pos_sale_payment_method(text)','-','95ec653e3798740122e2b31484a554d119e8c0a6d67c51181d16350eed281992','False'),
  ('private.next_pos_sale_folio(uuid)','-','33eb5064cb1925e83bc990c2c9940f7bf54a0b33b76aed01bb5ce639239ccadd','True'),
  ('public.pos_create_cloud_sale_cashier_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text)','S','394c870059a0d969e83a0780ed3f22f7ef35d1cb6b3f7958539744866d920120','True'),
  ('private.assert_cloud_sales_inventory_enabled(jsonb)','-','e39f5bf305a582e36c3d0c95c7508234266a4416709dff3e60bfd6315eecb9d4','False'),
  ('private.pos_inventory_movement_to_jsonb(public.pos_inventory_movements)','-','8a8fe962307ce13d869ba026d570cf7f199d743946cab55cba77de18d1d24c59','False'),
  ('private.product_uses_batches(public.pos_products)','-','93b9d45cdca0a6fe1a93f3a482bddfc996780b7e5f9b7ee7a2996994874b3cb7','False'),
  ('private.record_pos_inventory_movement(uuid, text, text, text, text, text, numeric, numeric, numeric, numeric, numeric, numeric, text, text, uuid, uuid, text, text, text, jsonb)','-','7591d65b51904121cb318670cd69b77fab7f2bac90cb2775b1d69c26f383301f','True'),
  ('private.normalize_sale_inventory_item(jsonb, bigint)','-','c4f503897d083bfba3993e5bd90c6dc5926d7171beca1b1e7ae118f8af3c439d','False'),
  ('private.resolve_sale_inventory_allocations_direct_rest_inv5(uuid, jsonb, text)','-','fed4bcdd16b440d9a9688d8acc05be1fbcc2241e3eaf5b9f0c59af11a9f70e65','True'),
  ('private.apply_sale_inventory_effects_direct_rest_inv5(uuid, text, jsonb, uuid, uuid, text, text, text)','-','3509cc79b4ad00bc9f721ef084d7032f4fe370a7b862a18df2e4addbd12e1e96','True'),
  ('public.pos_create_cloud_sale_cashier_inventory_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text)','S','d5399c1ea7ff782685cb1d46dcb33300d88170f955b60ef1d1499c869a5dfe52','True'),
  ('private.assert_cloud_sales_credit_enabled(jsonb)','-','3fabdb136d4d3fc3c214522297a05b0623f085e653be5c8ca0f24c2d7ad387d0','False'),
  ('public.pos_create_cloud_sale_credit_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','S','5cfd557b39547ebed27600f2464dcb01e6c44bc52a537e0d97d7e04c0d6a279f','True'),
  ('private.assert_cloud_sales_cancellations_enabled(jsonb)','-','72504e2c950865216cd5d7c26eda1acc7a882ab0744d88d041bee8d35ec966ef','False'),
  ('public.pos_cancel_cloud_sale_apply_fase6e_legacy_r1(text, text, text, text, text, text, text)','-','5c86d8f8690f745340a1c457888e6e30f8f0c10c5bd8f17003d4574c0f1be2e3','True'),
  ('public.pos_preview_cloud_sale_cancellation_legacy_r1(text, text, text, text, text, text)','-','47b3b2d10cb9b4cb2403cd5636ba2422887a689708242b8f65967979de29b9be','True'),
  ('public.pos_cancel_cloud_sale_unlimited(text, text, text, text, text, text, text)','S','655d5c97b9f9617db2f331f7fbb695c8d320d72789a9489eca84c90203339f6b','True'),
  ('public.build_pos_rpc_rate_limited_response(jsonb)','S','9ae8b4f2b5ac7619fef5c37f01b54975a23f1a85debd03357f60a85dcac911bc','True'),
  ('private.is_pos_batch_expired_for_sale(timestamp with time zone)','-','1365fd5d61a95b35a747777e76bb6c54ac98e8250b3601d050c12098c5f1a18e','False'),
  ('private.audit_pos_inventory_block(uuid, text, text, jsonb)','-','07752784753c03f0d3f91f9b032907745d5a725edfe96e4e6a93b35670dbf8c3','True'),
  ('private.pos_cad6_normalize_text(text)','-','9c91ccc5ce64476f86f381f13270214cb5b450bc0f2e7b5d45e3f3461cdcacbb','False'),
  ('private.pos_cad6_truthy(text)','-','975589aacaddfbacb43ec19bf96652329aa788280570814b715205ed4dbecb1a','False'),
  ('private.pos_cad6_text_matches_perishable(text)','-','9f891d14bd6ebefad8845cb137a783c8bb4b5dffd5034d20919a1a049219c2c8','False'),
  ('private.pos_cad6_product_context_text(public.pos_products)','-','732765814a832a2b6b0f17b3666fc274b4632aea1bf6527f60c0049d9560df2b','False'),
  ('private.pos_cad6_product_is_perishable_blocking(public.pos_products)','-','7cd1e28dd4844fddcc3c0371938714788ef05fddff24f59903d6595b6e507616','False'),
  ('private.pos_cad6_product_shelf_life_target_date(public.pos_products)','-','06f2ab6ef0e701b01ff35ca1c562cc6db7da5fc1d7fb15b59b95d4e073fda4dc','False'),
  ('private.pos_cad6_shelf_life_expired_for_sale(public.pos_products)','-','f0dbc0d4044a1486deba069ae3a6d1d52c09761ef5d1d6b885b7e67d729cd018','False'),
  ('private.assert_restaurant_orders_food_service(uuid)','-','86b566f20fd47f60864cb1f538d47b531894995dbf86338864b91bbf1f4d7524','False'),
  ('private.assert_restaurant_order_write_permission(jsonb)','-','9e778917c268cb2aedced80ad5f232e26a1b73812d0633d30eed74c059cb0950','False'),
  ('private.pos_restaurant_order_item_to_jsonb(public.pos_restaurant_order_items)','-','47727074fa991fd6f45745d2ffc332fbcbcc6607456d71661f7f0320289cb02f','False'),
  ('private.pos_restaurant_order_to_jsonb(public.pos_restaurant_orders, text)','-','dd52482e8c7ffd2aecabb076b9f7a82dc4ea66417c534c1a175cf69ece99bae2','False'),
  ('public.pos_close_restaurant_order_after_checkout_unlimited(text, text, text, text, text, text, text, numeric, jsonb, text)','S','c4a7ad1a27490b5b3b48646b856b451784d68e205a4b117f58b46a7c8a5717e2','True'),
  ('private.rest_inv5_modifier_inventory_quantity(jsonb)','-','df348f6f6b4fdcb4b918b758d204cd21f6fb0e6ab21fbbede7393df9b7efa75a','False'),
  ('private.rest_inv5_modifier_tracks_inventory(jsonb)','-','d4c5700954b8a1a08aecfe7a5da1cce6736a73247c0ae498734f1cb5f71e0501','False'),
  ('private.rest_inv5_build_sale_inventory_requirements(text, jsonb, public.pos_products)','-','ea2c2785cb067ac882b6a96c0e17214741f7ac0616c8d4779a22424fa562dfc3','False'),
  ('private.apply_sale_inventory_effects(uuid, text, jsonb, uuid, uuid, text, text, text)','-','0585bffa8ccc23fe2033c746a5e78c97e3ff3b512af9afe7ab8d2370ec6035e8','True'),
  ('private.rest_inv5_expand_sale_inventory_items(uuid, jsonb, text)','-','9ecc5435532a54ad485e2086d884d6cf904eeaf8add86d9a32889f5f5b17f842','False'),
  ('private.resolve_sale_inventory_allocations(uuid, jsonb, text)','-','1eb3f9b2f82fc77b408912c0194b431269a74cbb9a67bef4b4dd802e08fdcfe4','True'),
  ('private.rest_inv5_enrich_inventory_allocations(jsonb, jsonb)','-','7f83508c19fa4a958a974bca41ca6f78841caba267f9953ba17da76e58f1a634','False'),
  ('public.enforce_pos_rpc_rate_limit_v2(text, text, text, text, text, integer, integer, integer, text, jsonb)','S','9420cc32fc27ff8271809b9511c59391d809d19d35f563a270e660c5a36edcf5','True'),
  ('public.pos_open_cash_session(text, text, text, text, jsonb, text)','AUS','d648a5681285f51e8a83d03fd7b726451290ff95fdf9352ed6ab4e220ac787dc','True'),
  ('public.pos_close_cash_session(text, text, text, text, text, jsonb, integer, text)','AUS','bcfce94a4ab10a6fb312a618c0dd8288261127bb72bc29dcc8763b417f93156e','True'),
  ('public.pos_register_cash_movement(text, text, text, text, text, text, numeric, text, text, jsonb)','AUS','35e110f001d7dded52c706a33b4c5c49eadcd2a6049df8e5740da468b3acf652','True'),
  ('public.pos_adjust_initial_cash_fund(text, text, text, text, text, numeric, text, integer, text)','AUS','51be7845d820277762824e080d7f78dff099b5094a5ef255627058e6193b82af','True'),
  ('public.pos_upsert_sale_shadow(text, text, text, text, jsonb, jsonb, jsonb, text)','AUS','dfc3765bf8811d016e73a3db928c225a76a7737d48262503c214148ee2c28574','True'),
  ('public.pos_create_cloud_sale_cashier(text, text, text, text, jsonb, jsonb, jsonb, text, text)','AUS','fe19963468ef9a0819129f23b9be467de6bd68736ef98ce8939663467762e0fe','True'),
  ('public.pos_create_cloud_sale_cashier_inventory(text, text, text, text, jsonb, jsonb, jsonb, text, text)','AUS','cc2dfb7061edcb6fa705348bfa071f86acecb5927f2c51a6228f808bf4eef444','True'),
  ('public.pos_create_cloud_sale_credit(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','AUS','91436dfae00bd07afe82d221f8c8e20da8ec4d1e63c338ec352e85436341b915','True'),
  ('public.pos_cancel_cloud_sale(text, text, text, text, text, text, text)','AUS','f6e3b609a38dc3c52c56829e398afbcd850f1d92ebdef6f4937c1eb9fa4d8634','True'),
  ('public.pos_preview_cloud_sale_cancellation(text, text, text, text, text, text)','AUS','902b21dd3329c359a7f1d66a6bb6e8f24c0b728021c807b4b45bd081849e0fae','True'),
  ('private.ecommerce_license_feature_text(uuid, text)','-','1c221d586bcc7ab7316e361ef389b186a5adca0057c7c2120edc87d15f993994','True'),
  ('private.ecommerce_license_feature_bool(uuid, text, boolean)','-','5f17be372c6f00a754e31f10341bb767baf80f0c02065c583c04a30b203031b4','True'),
  ('private.ecommerce_orders_error_v1(text, text, jsonb)','-','272ae979e4dac6b227d859f52d62af6769fb8711a9c5b2c21ccd40ed20610065','True'),
  ('private.ecommerce_orders_authorize_v1(text, text, text, text, text)','-','d7b81ceec0c24eb208ad8ea9404f5937acae5c0e59004674f9739c2dbc98426f','True'),
  ('private.ecommerce_pos_draft_authorize_v1(text, text, text, text, text)','-','f86d42332be01f2bbc08303214fcbb5720e3ada833abc2612cfabf1de5848da3','True'),
  ('private.require_active_admin_session(text, text, text, text)','-','82a5ab0e412ca465200fd19e873719fafbda9bc1a1dbb06bfbc440a9ae9a589d','True'),
  ('public.pos_admin_close_cash_session_unlimited(text, text, text, text, text, text, numeric, numeric, text, text, integer, text)','S','4522e5fcc06f24e19361bea6de417e121fc84f0757fd122e01af73776397a6e0','True'),
  ('public.pos_admin_close_cash_session(text, text, text, text, text, text, numeric, numeric, text, text, integer, text)','AUS','728fa394737e0c5113f099ef0c629a1cb5ee05915a6c39ab0c34b7758d3898cf','True'),
  ('private.resolve_pos_actor_type(jsonb)','-','fa288fd6980ecf17b1fca42583726f1f80634c3a955a144031ae20f5487e4315','False'),
  ('private.resolve_cash_station_for_device(uuid, uuid, boolean)','-','9a0e67b40644dc91c6ecbaf6b360231f781608e1dcd80722d2afd067a9b447f6','True'),
  ('private.assert_cash_session_station(uuid, uuid, text)','-','e4c5c7d3e4a87b059ab83fec108e117dbc8d9fda1af5fa1587d4a35c50ceccad','True'),
  ('private.financial_canonical_json_v1(jsonb)','-','f84ce2484ed94d569f830c1de30b9d25b88ac35f832498df1f5897c4a93dbd71','False'),
  ('private.financial_operation_hash(text, jsonb, text, text, text)','-','98da457c7d537cb0cdc38fcd3750d9a37e4cb07c62d2c634dc7c1ed3bb8290cd','False'),
  ('private.assert_financial_request_hash_v1(text)','-','731ebdc6b45451b19e2f46d3ccb1b34fa458c1d8ba1d96c06d645209decdbbf1','False'),
  ('private.financial_operation_internal_key_v1(text, uuid)','-','89dc76a906d622344e5abbb388c3c0026b74a982494a81bde9a2a65ecc7f5afc','False'),
  ('private.lock_financial_operation_v1(uuid, text)','-','dfd85a0c454d18628ddf081e9d14a00f2d1b5befa70a0bdd23399587ad9cf16c','False'),
  ('private.resolve_financial_cash_station_v1(uuid, uuid)','-','e3987ca4f54002595aac5fa43ac5122c633d229856cf60a9e904b03421e44129','True'),
  ('private.assert_financial_operation_origin_v1(public.pos_financial_operations, text, uuid, text)','-','bdbe8b96ee82cee7cc1c72814d930b95ec3433fd4e93a1461bfa900af56435ea','True'),
  ('private.financial_decimal_v1(jsonb)','-','58e1d7f9bed0acd971d9628d13b4d934076d38173a93db11080f27f273c67397','False'),
  ('private.financial_integer_v1(jsonb)','-','d19ef27c76cf3c55ebda3b5f92a37948cf7a4f6b010740c88b635abb471b40b1','False'),
  ('private.financial_first_present_value_v1(jsonb, text[])','-','0a6720ba90266af8a1cf2f6ed17cdfd200cf98748b178cf8e126149149f951de','False'),
  ('private.financial_first_nonblank_scalar_v1(jsonb, text[])','-','b529a212e31908ee78b31e109ec0401a25757127770b2034a123362cb104cedf','False'),
  ('private.financial_text_v1(jsonb)','-','902bd5dbc1ce8e45f1862c2f39af84efef3be3c7608b0eacc97502a611b130ac','False'),
  ('private.financial_timestamp_v1(jsonb)','-','5b0a9e37f06e77270c1add0e98d37c957d98676409067546ceb4e6068df2ab35','False'),
  ('private.financial_payment_method_v1(text, text)','-','aa384e4e806281cd8b3a967d27d6b2e5897ceacaf3841e475641feb2b4f23065','False'),
  ('private.canonical_financial_batch_allocations_v1(jsonb)','-','1ea2f1c9bfb81d86668cc93df4dba88bcbc34957c69390987c73cc811d1e8f18','False'),
  ('private.canonical_financial_selected_modifiers_v1(jsonb)','-','19c211f16afdddfe8ceb894db5d6518e14431ea8652195bb390722ecc288cfc7','False'),
  ('private.canonical_financial_sale_item_v1(jsonb)','-','c23867dd4029dc64aa8583d8fa3914907d4723ade38adc36ff195537ce3e528e','False'),
  ('private.canonical_financial_payment_v1(text, jsonb)','-','b497a6834aa7fe0408737431641e6575d508aad8faf58a1b8b2777a664ceceb2','False'),
  ('private.canonical_financial_sale_v1(text, jsonb)','-','f04c4253c03e32f0ed900858b5b302072f73c3200034596de04753aca11065fe','False'),
  ('private.canonical_financial_request_v1(text, jsonb)','-','5d86b49d983679d4f3c4892ba89db3fb2394d1ca101387ff73c5ad81edb76ba2','False'),
  ('private.financial_execution_request_v1(jsonb)','-','08f411c0f7f2ff0032bece32afe3e2a3825f53582317c89c1a509bc597130de8','False'),
  ('private.reserve_financial_operation_v1(uuid, text, text, text, jsonb, text, uuid, text, text)','-','9efcf5bc46e0240e48400169e7108bee61a19b0bcccb56ed5f92dd3edf890225','True'),
  ('private.assert_financial_legacy_result_terminal_v1(text, jsonb)','-','9ff3687c5c492c92cf6b18d51c99ec125dabd8d9681ab7112c4a66914e58ab7e','False'),
  ('private.sanitize_financial_response_idempotency_v1(jsonb, text, text)','-','ecc6174c06b447860751d9b90cb77e9ac28c28222d63fff0c86de80783e6767e','False'),
  ('private.assert_financial_response_no_internal_key_v1(jsonb, text)','-','fe5068b6290e3bcd1dccd9672a261e976e67771a2ebc1b0168017c9ee5813b57','False'),
  ('private.public_financial_response_v1(text, jsonb, text, text)','-','1dceb88b58d1d27d17629137479594587974c80fd4761204038970258e24ee9e','False'),
  ('private.complete_financial_operation_v1(uuid, text, jsonb)','-','358f59841453615e1f262a3972e358d7c94abc6eaa52f5d21bd0d8ade1305526','True'),
  ('public.pos_execute_financial_operation_v1(text, text, text, text, text, text, text, jsonb)','AUS','baac57c742a6796fb63659f7dd338ebcc910d5ba54bee014b9b0f0dc23fa3520','True'),
  ('public.pos_preview_cloud_sale_cancellation_unlimited(text, text, text, text, text, text)','S','d007999095f829b627f2b2b4f77b8a1aab45813642e320dd58cb1a544e8cb4d5','True'),
  ('public.pos_cancel_cloud_sale_apply_fase6e(text, text, text, text, text, text, text)','S','a9ab56f799a99a82345c74cae158af3d6a33ee7faef266bd2b60ddc0037ce336','True'),
  ('private.r2b_modifier_matches_v1(jsonb, jsonb)','-','ab5712369e2a7aa2dbb31999146830a9c6238b5d60e0c97571a1f7fb7c643c7e','False'),
  ('private.r2b_normalize_discount_v1(jsonb, numeric, text)','-','7eb07f18bfeae01eeba88c453207c1018e818cc03ae4674e7122023bfcbc3f4a','False'),
  ('private.r2b_authoritative_modifiers_v1(public.pos_products, jsonb)','-','85f4e3b070ad6635087e258d8314d8d8dae70a6917a95587c7c12ab3f2cb11be','True'),
  ('private.r2b_assert_sale_idempotency_v1(uuid, text, text)','-','a24d169880d711caae24fb32a5d2471132b19b7856aadc0b6ea4dca8572e6039','True'),
  ('private.r2b_authorize_sale_financial_request_v1(text, text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','-','4cca738986cf9b631a79ae8272da4a0e115424eee0a35b41b244afb9150c0554','True'),
  ('private.r2b_finalize_inventory_costs_v1(uuid, text)','-','6100277afd16ad0a60da998d688cc87ed9b194e732a9cebc5cb791ce6301ddd7','True'),
  ('public.pos_create_cloud_sale_cashier_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text)','S','dda3977674034bddb8c45b170fac065df9ea6e3c2438446b98b07a766e651e4d','True'),
  ('public.pos_create_cloud_sale_cashier_inventory_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text)','S','1824b55f04474ff89b1d94baee3609d11ce9aa73b9c9ea40c7a600cc11efc216','True'),
  ('public.pos_create_cloud_sale_credit_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','S','d1969e0a2f792bf5ed21573c954afc04e599d0f36e2ab7b64febcce17314d15a','True'),
  ('private.assert_cash_sale_station_for_request_v1(text, text, text, text, text)','-','940ef337ad76bcbbd984c172747fdfc83d596557c601cd435f13e4d3380b8818','True'),
  ('private.derive_pos_operational_prefix_v1(uuid)','-','8fe944717f4d599f965a9bfff5d9454881cf960f7686027790f29cfb4b244917','True'),
  ('private.format_pos_operational_folio_v1(uuid, bigint)','-','4c15b916beb4d61a5c1bd16ef5212598b3042e6298f56a6a700971df250f531a','True'),
  ('private.execute_split_sale_financial_v1(text, text, text, text, jsonb, text)','-','db6888669ab03f4ab822a8be524f7974094bc1cba77cdc43a3ac1ce00c58bfd4','True'),
  ('private.execute_layaway_completion_financial_v1(text, text, text, text, jsonb, text)','-','7760725efc215e1dfa9b6df532569d6e77e4331f5124911e4e4d15032decfea4','True'),
  ('private.assert_cloud_layaways_enabled(jsonb)','-','669fffa45ac88c956b3af4694650689d0ca2c40095fed5d447457dcf89d2188a','True'),
  ('private.layaway_request_text_v1(jsonb, text[], text)','-','d20b0e54a4fc53d8d29b3c9109b092c70b9c4496c142272aaf01c4321d58b9ee','False'),
  ('private.layaway_request_numeric_v1(jsonb, text[], numeric)','-','33dfdbb64350d70d4ee52a91474591cc502357e3b931806d036ca897d113af8d','False'),
  ('private.layaway_request_bool_v1(jsonb, text[], boolean)','-','4dec97e43bfd99589ebb2c018acfc02175ad1905c957f2f43e09383b2ef12bcd','False'),
  ('private.layaway_request_cash_session_id_v1(jsonb)','-','402452f9622da55bcd5210b45a387aefece62a8aa1716561b0ae225684076f44','False'),
  ('private.layaway_request_id_v1(jsonb)','-','8c29b76472a2ac86a03d5c98e16df6e7e3c6cd63c4d45a2209cc81033881db4e','False'),
  ('private.layaway_payment_payload_v1(jsonb)','-','aed8d48a1dffe079a1188b2290194f2abe27ab2ebeb92ccf9ac7bcb12803da52','False'),
  ('private.layaway_record_v1(jsonb)','-','ba66621c76f5aed4cd1bf6261f8d0e4b0bef767e795f62db08d2f7d1ca4d1c01','False'),
  ('private.layaway_deadline_v1(jsonb)','-','ae83f05ef40106e039a2dc65b3afa7d3c7df58310087fd3a5b21e241cc8e3f23','False'),
  ('private.canonical_layaway_item_v1(jsonb)','-','508acba9d2158607a33b5be25e8ea3d9e4f47519d22c846a17a0adee18e2893a','False'),
  ('private.canonical_layaway_payment_v1(jsonb)','-','6c5c1a09937bd13288aa42ffb13957f1873e6eb92da297143a84a084d3ddcebc','False'),
  ('private.canonical_layaway_request_v1(text, jsonb)','-','07fbaa6c03ff9da374196f5836c0dc52c07314a5ab0742cdf1ce42a09eed2196','False'),
  ('private.layaway_execution_request_v1(jsonb)','-','77998ee0603ac2235afcb3f9d1a1cdb48a42dd9fb4c2437686dae94106487fdd','False'),
  ('private.pos_layaway_reservation_to_jsonb(public.pos_layaway_inventory_reservations)','-','1f3f09e1b91ada904854569308cd043db5b619471ccb190e620bbbf57ee59081','False'),
  ('private.layaway_cash_session_v1(uuid, uuid, text, text, text)','-','25ee34bee9eb779e11a0dc8d92445c8c015415083808adb4f34fe75833942c25','True'),
  ('private.normalize_layaway_items_v1(jsonb, numeric)','-','172db9448141041a966b1c3fa5a4b359f40c8c8f29a643bb6dbf24f3aca697bf','False'),
  ('private.layaway_authoritative_base_price_v1(public.pos_products, public.pos_product_batches, numeric)','-','3d988f156222a9f1e78588d3cb1a8bb4c8a26bb6dc4acdf0e1738bd822c4ce19','True'),
  ('private.layaway_authoritative_item_v1(public.pos_products, public.pos_product_batches, jsonb)','-','baf0e992a6c36fc16be5d206c92a32952e3b90ff277de043e22263cd1f6a3fde','True'),
  ('private.reserve_layaway_stock_v1(uuid, text, jsonb, uuid, uuid, text, text, text)','-','e4b57ea798ceba8618216946371205f22a7528a84049d62bde9d7c4e927e9c46','True'),
  ('private.release_layaway_stock_v1(uuid, text, uuid, uuid, text, text, text)','-','2adab238c8118759faec8f3b34d495f2e30e32d734d8932394f4d93990e4e9d9','True'),
  ('private.consume_layaway_stock_v1(uuid, text, text, uuid, uuid, text, text, text)','-','dd1483d2d300a4553732612e6fa373eca6092d966e55fb42526adf0aeb68f74c','True'),
  ('private.execute_layaway_create_financial_v1(jsonb, jsonb, text, text, text)','-','2a740d2e03ca6cd79268327b25dac2899e391009ab204d24b9c020e355381302','True'),
  ('private.execute_layaway_payment_financial_v1(jsonb, jsonb, text, text, text)','-','f1da91190545a1e51baa4fcf80ce3e495a404ecbbdb716f6e5fbc864dccf5508','True'),
  ('private.execute_layaway_cancel_financial_v1(jsonb, jsonb, text, text, text)','-','b0e30d7772d6f51f30cbc5aa41f9a1902895ff65df6873289fb4f10ba9df81ac','True'),
  ('private.financial_layaway_item_allowlist_v2(jsonb)','-','7ce33b1c2ea8c1bd6b954ce8b253daaae6bb0ae86c80156b06a2117202b28041','False'),
  ('private.financial_layaway_items_allowlist_v2(jsonb)','-','a3478754b1dddccfd4c944425feacffcf3399dc39021b578eabdce5f60f589e8','False'),
  ('private.financial_layaway_allowlist_v2(jsonb)','-','ec3dfbc7673e8ad9444d00d10925c245d79b0e50dc778e12fb6568e7ef5bd97f','False'),
  ('private.financial_layaway_payment_allowlist_v2(jsonb)','-','d37e711839292f762e1f98b2e2cb55cf18e413b8701b2ffaa9e27a41aa6db18f','False'),
  ('private.financial_layaway_payments_allowlist_v2(jsonb)','-','d8bfabfb40c861fb4240510d17d9cf192d042308a6f50821bddfb12d8ea955da','False'),
  ('private.financial_layaway_reservation_allowlist_v2(jsonb)','-','82de5b3652cad4db757e18dc858d248fe1e614f8519650ba5fa18af523dd9ff0','False'),
  ('private.financial_layaway_reservations_allowlist_v2(jsonb)','-','cf7205553415a00de02c0bfd463adbdc847b54395575758b9f095eb315d0649e','False'),
  ('private.financial_cash_movement_allowlist_v2(jsonb)','-','88276e3aa0a360906d2f8a439dc11f13c34a4a1131c497c5a7d105ebc5d969d2','False'),
  ('private.financial_cash_movements_allowlist_v2(jsonb)','-','ea15dad54a6eda62140e0af65de56c03739e144c61c3879bdac880ccf7237318','False'),
  ('private.financial_inventory_movement_allowlist_v2(jsonb)','-','a89d96d9a4b27f2c9fe80fbcece0895aab068cf2871e0abd037d4b89ef059d91','False'),
  ('private.financial_inventory_movements_allowlist_v2(jsonb)','-','d0ef027f4b3805585320a51a691dea9703ac6101e06e236bc6d0f9d5dc65ea3e','False'),
  ('private.financial_sale_allowlist_v2(jsonb)','-','68be7b328909e0edcf3523044df39ab0e4de8cb9ee3997ff771d30c856db40b6','False'),
  ('private.financial_sale_item_allowlist_v2(jsonb)','-','c8a3eecf49d680ed102e347148b616fcb20d501f41389d3b179ebeac4f2c0aea','False'),
  ('private.financial_sale_items_allowlist_v2(jsonb)','-','cf3f59d3628c86074e40ff548320578902a81585ad192d52ca7ac7f7fb9631bb','False'),
  ('private.financial_sale_payment_allowlist_v2(jsonb)','-','0d35008ffd25798fe94a5054adc2e88e7015f2ff1ba84457bc64300a6872a70a','False'),
  ('private.financial_sale_payments_allowlist_v2(jsonb)','-','4f3e65df7900e6cffecdfae32a809156311889e01c4ba586691a04caa2b0a6ca','False'),
  ('private.financial_event_allowlist_v2(jsonb)','-','1a84689f5fdf8fe391cf763d85a47e5e4380eef274178cb0e58754e075e5e2e6','False'),
  ('private.financial_layaway_response_allowlist_v2(text, jsonb)','-','8c2b64f31979d2772cf1f2a8d82fb04bb464bcdb7eeb13b4de2a2dd7fb379f1d','False'),
  ('private.pos_layaway_financial_to_jsonb_v2(public.pos_layaways)','-','d06f504de91b0301d45cd304a19c79f56b98ae65ae4e34f3d007a1ffafabd57a','False'),
  ('private.pos_layaway_payment_financial_to_jsonb_v2(public.pos_layaway_payments)','-','f1aed2c542f92434f7bee6a3c221a33aeb49e1274f70340f404f658f2b577ae3','False'),
  ('private.pos_layaway_reservation_financial_to_jsonb_v2(public.pos_layaway_inventory_reservations)','-','08713fa8e11a3daf22fb4284b375e83a5074b15e6e02d2f3a44bf8b4d0a275af','False'),
  ('private.pos_layaway_cash_movement_financial_to_jsonb_v2(public.pos_cash_movements)','-','6e587ab03890af4b8f304bb2f9c851ceddcb209287c08b8fe87f8bd1e9135d6c','False'),
  ('private.pos_layaway_inventory_movement_financial_to_jsonb_v2(public.pos_inventory_movements)','-','75f40f3710b48db86ddd0936bc0d719733aac112a0bcb09b7f80496d7d557dba','False'),
  ('private.pos_layaway_sale_financial_to_jsonb_v2(public.pos_sales)','-','e0aa26667932c1d426e4197596289f78a013ab062a8a498af076581285201f7d','False'),
  ('private.pos_layaway_sale_item_financial_to_jsonb_v2(public.pos_sale_items)','-','10207771a2381d616a13ba2fb5c40a6173e0c4ecdc0ad60c1b7253fce978a62c','False'),
  ('private.pos_layaway_sale_payment_financial_to_jsonb_v2(public.pos_sale_payments)','-','a86a3d58ca311d82ee704666b5a8897101c9047aac9e7b6d02c4e0096139831a','False'),
  ('private.pos_layaway_event_financial_to_jsonb_v2(public.pos_sync_events)','-','a5fc8e79736cc83228f3746a3399aeb40fcbbf94e774a41a5d5274a01acfebbf','False'),
  ('private.financial_compact_object_v1(jsonb)','-','e2593289cbe6b6a7f65bcd8cf178bf326e1999b050c5fcb9ccda769060f76aa3','False'),
  ('private.canonical_layaway_financial_item_v1(jsonb)','-','3ffcf5b0ecd32d08adf2bb0ae0bdd44275aa5d1a5ab5864d6c0dc47a128e293e','False'),
  ('private.license_entitlement_state_v1(uuid)','-','115993696208c478add9fe4a465304e936b92d187aa0221b65c01792eee6c7cc','True'),
  ('private.post_downgrade_cash_boundary_v1(uuid)','-','c2f159f2252fb50137b952cf8a5d5e1472c4c58ce55c42a8f0aec8a4600e07a7','True'),
  ('private.post_downgrade_cash_session_evidence_v1(uuid, text)','-','7af06314c7c868349b4e6ee69473450275994cf236a516c0e3b70d6ef7f615e5','True'),
  ('private.execute_admin_cash_close_v2(uuid, uuid, uuid, uuid, text, text, text, text, numeric, numeric, text, text, integer, text, text, text)','-','c13334e4e5eca1ce838e0e2ba30ae06516f59e8b2d1d182587ba90836985b8d8','True'),
  ('private.canonical_financial_split_payer_v1(jsonb)','-','3af3865818b5c958821ad13563885545c39bcc9536cccc461072a5fb19cc2d06','False'),
  ('private.lock_restaurant_order_settlement_v1(uuid, text)','-','cc05a9189c19a7a888e22efb15057ff4c29cd927f6f81a40228ef102069ffe8b','True'),
  ('private.canonical_restaurant_settlement_v1(jsonb)','-','12cbe86f8273fe0344ea1c3584e74478f997a15b10386d8d0140c1ba65c735e5','False'),
  ('private.assert_restaurant_sale_dispatcher_context_v1(text, text, text, text, jsonb, text, text, text)','-','f074a476fc610795669bd9b0ee52a63880508e3829f4d373ac8a5e8d637225da','False'),
  ('private.enter_restaurant_transition_write_v1()','-','22140d1d5c7b8f03f601b234f2eb9e6de8422a36730cd297efa27c0db37ffea2','True'),
  ('private.enter_restaurant_financial_transition_write_v1(text, text, text, text, jsonb)','-','a8b0a3a98b3818bc5a321011c73796c06c4f78390ad94a685c6a6655facb3713','True'),
  ('private.pos_fin01_enter_pilot_v2(jsonb, text, text, text, text, boolean)','-','c30d1d632de68f184f6f4607731db61b8e20544a53f8864d296d4f4f08fc25d8','False'),
  ('private.pos_fin01_leave_pilot_v2(uuid)','-','d94e8289791bf71ccb021a3e669cf85fcdadd61bf7d1095384bae22d86511eca','False'),
  ('private.pos_fin01_validate_sync_contract_v2(jsonb)','-','84dc110f56fb300491e6185e986500e222459de9f28c9c1826be8788d5de62d1','False'),
  ('private.pos_fin01_rate_limit_v2(text, text, text, text, text, integer, integer, integer, text, jsonb)','-','be7f65f9a7676c7eb03e8c4c0e0e60b3f2d8024d33f92b45d71e479d9bd3b326','False'),
  ('private.pos_fin01_client_identity_v2(jsonb)','-','1c21a1d14d3d62995688c49a9860dcb3f2c96e8b07c72d4eccc81ea0bb4ddfa8','False'),
  ('private.pos_fin01_customer_ids_v2(jsonb)','-','e888c75163603cf88b847139fd0694e1ed4db48aee201b3f22f28392cd69f987','False'),
  ('private.pos_fin01_customer_projections_v2(uuid, jsonb)','-','8d6bce6c626a42e3c672ca47e0f2e1b01547644d7dc30a6def888ac80450694f','False'),
  ('private.pos_fin01_sync_envelope_v2(uuid, text, text, jsonb, jsonb, text, jsonb, jsonb)','-','56853b8bb18de804a32a2224c951c75b43b7e924730e59e485702faa28fabea4','False'),
  ('public.pos_fin01_sync_contract_v1(text, text, text, text, integer, text[])','AUS','2faa95aee4eb5f43e39d31dc847cf52b7904228f2b6e05535b21f7d31e468ff1','True'),
  ('private.pos_fin01_create_credit_rate_limited_v2(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)','-','b9a294608fe6f85910e5f99514728c33c1e9ce34bec15ea006aa8cdee822e57e','True'),
  ('private.pos_fin01_cancel_sale_rate_limited_v2(text, text, text, text, text, text, text)','-','4193b87d7022820aa95fe310ab9550426556a0a21abbd77f732d504bf3b99299','True'),
  ('private.pos_execute_financial_operation_core_v2(text, text, text, text, text, text, text, jsonb)','-','61f121baa98c86ddf1a3c2e2b27d26a70bcd9b6609d4ca5135e9883aef084c0e','True'),
  ('public.pos_execute_financial_operation_v2(text, text, text, text, text, text, text, jsonb, jsonb)','AUS','a9e1f6fa798a89abe20b4c1cbdfa3bc592a1d162f382568b509680f3e49e9e4b','True'),
  ('private.assert_pos_credit_sale_permission(jsonb)','-','62669dd6cd1c123273fc6dca76a222f773d081ffedfe1d877aa84df85bd70f6c','True'),
  ('private.resolve_direct_partial_inventory_v1(uuid, jsonb, text)','-','cdeb867fc298213f1575b1ddba23435f732aad857e8b3291ccfe2e0926e6a1ce','True'),
  ('private.prepare_direct_partial_inventory_items_v1(uuid, jsonb)','-','dcc042800328a5d17a9a3db5c10536b5ece24cd1ac3cdb38381b526bbbb67c96','True'),
  ('private.assert_legacy_cloud_sale_no_inventory_required_v1(uuid, jsonb)','-','2d13f991ead39dcdbdd0d58f249632da6ff248b7748d165d3978461c79769c8e','False'),
  ('private.far001_financial_pharmacy(uuid)','-','11da09cf58b01cdcc88a25c9850e7106f1fffd955e92d4ff92c04d2e9c0b8499','False'),
  ('private.far001_report_line_cost(public.pos_sale_items)','-','02fe53d1834c508f0623290aeb615717bdc974e9554dd0bd11a61f27789f3444','False'),
  ('private.pos_sync_frontier_lock_keys_v1(uuid)','-','2345e7a3fd79d5234ee4f3beff01ed2e81be829bbb7d48c8e4f4008e7d49b574','False'),
  ('private.pos_sync_frontier_lock_exclusive_v1(uuid)','-','ebfa5613795ac38dadfa012cd7507ca738fbb47b9c6f8987ab185ced56b2fb94','False'),
  ('private.record_pos_sync_event(uuid, text, text, text, uuid, uuid, text, jsonb, integer)','-','e692c4538e640f6350cd620999dd1f846a8ed9c832f8c5e213accbb8ffe94c07','True'),
  ('public.pos_replicate_local_sale_v2(text, text, text, text, jsonb, jsonb)','AU','04543d9fc6dd2bd393b67e2953bb1a2ee53fb19115b960310467b9e71412df7d','True'),
  ('private.pos_record_shadow_collection_evidence(public.pos_sales, jsonb)','-','704591642a4ac3f079d11c3404e1a1e53c43e46e926bd4913c9f1fdc93604229','False'),
  ('private.credit_allocation_refunded_v1(uuid, text, text)','-','0cb6e131a77476f1dc77c70e00a1196c5f1fecc629e2ea80ab543b0d412f8ef7','False'),
  ('private.credit_refund_sale_v1(jsonb, text)','-','bfb5a4d2080b7c340d883139c4525346103ff0f15c393927381452d9d5821417','False'),
  ('private.credit_refund_cash_session_v1(jsonb, text, numeric)','-','e207c4fad0c2d96d4a7d79db210ca5ccaf22ae755dcde9cd7f4f9ef1f58e603f','False'),
  ('private.execute_credit_allocation_refund_v1(jsonb, jsonb, text)','-','4c0e8e8a84580f6cd9111fc7b0d48930d3b19ff19bd0d5f4d0ac45dcd9535bfa','False'),
  ('private.assert_legacy_credit_refund_admission_v1(uuid)','-','b1167997f0383c1ff55fea2a89d77b3dea56b8ae14b6a7226493004b95ecdd84','False'),
  ('private.pos_cad_business_timezone(uuid)','-','4e1445c36b817c6f3b9f1979e332688567882c39de6b85b19fbf4fdf819ed1a2','True'),
  ('private.pos_cad_business_date(uuid)','-','143f1803f658f2e2b0519158fa8b724c8a439b64966f588bec337bf5e4f062af','True'),
  ('private.is_pos_batch_expired_for_sale(timestamp with time zone, uuid)','-','8b3c024e28a16d2b2360a336b3618fa86b0052c74d65316c93b0f410b602853c','True'),
  ('private.far_cost_lot_evidence_v1(uuid, text, text, numeric, numeric)','-','01c698e8350c229f8e6470f7a88af978b4865a232986a57d2a4a031cc941335e','False'),
  ('private.pos_ecom_assert_no_protected_sale_v1(uuid, text, text, text, text, jsonb, text, uuid, text)','-','aa85f60046166a1f57d3840cefbe2d76736a8c3bf32e55fb06cdabc22e85b8a5','False'),
  ('private.pos_ecom_cloud_request_digest_v1(jsonb)','-','110382449f99c4d97a46d9627e07ab38aebb4daac80bd80350b37583a14081a2','False'),
  ('public.ecommerce_execute_pos_cloud_authority_v1(text, text, text, text, uuid, uuid, text, text, jsonb, jsonb, text)','AUS','316eb70981b61b5f4d4f3cd7833a3a9fdd426a8d408dcbd6c7ec090fd00c75d6','True'),
  ('private.pos_loyalty_license_eligible_v1(uuid)','-','d2cd4eeb11d34ed164ce589069faa0c66c99466adbec825aadc7aff362a29a73','True'),
  ('private.pos_loyalty_request_has_wallet_v1(jsonb)','-','a1e4b793f4f37b79f1df9a8ee85b8f9f097dec6d630b2d6badecda1616528526','False'),
  ('private.pos_loyalty_fin01_authorized_v1(uuid, text, numeric)','-','1eba0210141a04ac6927b82d44411f89f9e093d3f329faa363d931bc619aa28d','True'),
  ('private.pos_loyalty_sale_lines_v1(uuid, text, jsonb)','-','76c8d9ad76831d3ef6ccfbb9b43433a822f4f3f6322f3232d451e0b4bc4b272e','True'),
  ('private.pos_loyalty_expire_account_v1(uuid, uuid, uuid)','-','99891413b71b2eeb23fbc8cc2ba0ec837917f7aa860b0892a3909cf0c3822b69','True'),
  ('private.pos_loyalty_authorize_fin01_request_v1(jsonb, jsonb, jsonb, text, text, text)','-','fe59dfd455815bc83867c74c78eef400e54c75e5339faa71868f0564fdafbc46','True'),
  ('private.pos_loyalty_process_financial_sale_v1(uuid, text, text, text, text)','-','08c8afa367c825ff56b1cf6580b88b31a095183b8827f523e88a45b7382fec32','True'),
  ('private.pos_loyalty_budget_month_v1(uuid, timestamp with time zone)','-','35d2a2d1686f998ece3039c98d1b80c2f40ee7ffe84c331cd226552598a5b733','False')
), patches(signature,guard,definition_hash) as (values
  ('public.pos_upsert_sale_shadow_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text)',' perform private.s41_admit(p_license_key,null,''shadow'',p_idempotency_key,null,p_sale->>''id'');','ef66d4cb3f90d74948367c67692cac98af94d646be0874525d6fb1608cb30774'),
  ('public.pos_create_cloud_sale_cashier_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','a1cf6be6d5a230bc533ccfb5cc13f1f4987e062ea141a308d72b9d21fcb4badb'),
  ('public.pos_create_cloud_sale_cashier_inventory_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','559cdc80897195df15ddc052d273e3fde00ecc57212f199ee9f798008e33d5c1'),
  ('public.pos_create_cloud_sale_credit_legacy_r2b(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','bb71985a95d4e728ad1b24d5a3d824fd1fe1c5e70fc27fbdd9e25c4a3977975f'),
  ('public.pos_upsert_sale_shadow(text, text, text, text, jsonb, jsonb, jsonb, text)',' perform private.s41_admit(p_license_key,null,''shadow'',p_idempotency_key,null,p_sale->>''id'');','b237095755cae60148750207e3ed37d4be9a3ecf9083eb8ba4d79195a5ae6579'),
  ('public.pos_create_cloud_sale_cashier(text, text, text, text, jsonb, jsonb, jsonb, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','cb86a9ad38b7f21f67ac326fdc6c6fb4cc848ff006ce0ed64cd5e56b3d769abe'),
  ('public.pos_create_cloud_sale_cashier_inventory(text, text, text, text, jsonb, jsonb, jsonb, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','16b0e2dcd2736a7564fa945f652d5a8eb0f7736fd38ffd7dff7c50e5139c0688'),
  ('public.pos_create_cloud_sale_credit(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','31391f86d9be0d2fd274bc5dc5bdc163e8f1620ab7ec8c27a40c23e77399274b'),
  ('private.reserve_financial_operation_v1(uuid, text, text, text, jsonb, text, uuid, text, text)',' perform private.s41_admit(null,p_license_id,p_operation_type,p_idempotency_key,p_request_hash,p_canonical_request#>>''{sale,id}'');','0986275a09bdbf1999368b59154f8c6f3f11c55e9be58fada736108040ff93a5'),
  ('private.complete_financial_operation_v1(uuid, text, jsonb)',' perform private.s41_admit(null,p_license_id,''complete'',p_idempotency_key,null,null);','1fd1299ea393f0f35aaf01190850c321060b9426b2c176a07557376aff20aab4'),
  ('public.pos_execute_financial_operation_v1(text, text, text, text, text, text, text, jsonb)',' perform private.s41_admit(p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'');','efb6e4c3075aceffc3bb7257674e7e2f5a9d20643cb1e3942d645c9117141112'),
  ('private.r2b_authorize_sale_financial_request_v1(text, text, text, text, text, jsonb, jsonb, jsonb, text, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','e2792e1ac54f5fcc1b00d28878bcfd9f45e4c0b662790d4962e4ffc7758a5902'),
  ('public.pos_create_cloud_sale_cashier_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','04eb440ceab8bebb800211b5b2642287343092d99a6683225660b16630c3f2a7'),
  ('public.pos_create_cloud_sale_cashier_inventory_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','e638163ddf377b45e7cd63ad54364acdf85fe672213f44a6aa7bebbb86cb42fe'),
  ('public.pos_create_cloud_sale_credit_unlimited(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','6ebe2263356474db1f1601ed9bc6e5bee96be76850aa22a344baf04f70fbdd3c'),
  ('private.pos_fin01_create_credit_rate_limited_v2(text, text, text, text, jsonb, jsonb, jsonb, text, text, text)',' perform private.s41_admit(p_license_key,null,''legacy'',p_idempotency_key,null,p_sale->>''id'');','cb4304dd63e23c12ce8fd894a58be3e8db71af15365aefd1d6cfcbc5505ecf3e'),
  ('private.pos_execute_financial_operation_core_v2(text, text, text, text, text, text, text, jsonb)',' perform private.s41_admit(p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'');','f2d2174a75a5a393b916d3a814b743b65652dd396177eed9a49ed84cf12ff3c1'),
  ('public.pos_execute_financial_operation_v2(text, text, text, text, text, text, text, jsonb, jsonb)',' perform private.s41_admit(p_license_key,null,p_operation_type,p_idempotency_key,p_request_hash,p_request#>>''{sale,id}'');','6bc46a41bfc9a5d3255bf9cc3cd28d477775f459ef1d1bf5860170a64ba84523'),
  ('public.pos_replicate_local_sale_v2(text, text, text, text, jsonb, jsonb)',' perform private.s41_admit(p_license_key,null,case when p_event->>''kind'' in (''inspect'',''cancel'') then ''shadow_existing'' else ''shadow'' end,p_event->>''event_key'',null,p_event->>''sale_id'');','b4ef720bd86456613669c66bafbea194c2cef18ea4557827074f89868324c374')
), bindings as (
  select e.*,g.guard,g.definition_hash,p.oid,p.proowner,p.prosecdef,p.prosrc,p.pronamespace
  from expected e left join patches g using(signature) left join pg_catalog.pg_proc p on p.oid=to_regprocedure(signature)
), old_triggers(rel,name,flags,mode,body) as (values
  ('public.pos_sale_items','trg_pos_sale_items_fill_batch_snapshot','23','O','038c1f272150cbb9ba42b43d0450b59791008b2eccf0b878a94b3c89b04f4864'),
  ('public.pos_product_batches','trg_pos_product_batches_shelf_life_guard','23','O','cda857964dd80a0b3d8d5167fe427480fdb18134a5c8d2b7ed4d47143440ea6a'),
  ('public.pos_sales','trg_pos_sales_normalize_ecommerce_traceability','23','O','9ff580f63c48803ecf95d5a185204193838674d0cc71594ae7176d476aeb5263'),
  ('public.pos_cash_movements','pos_cash_movements_station_guard','23','O','689e80c95179415f605c8a6cfc11c6ffff5654121d7a9b183b82a5a5ba42b3ec'),
  ('public.pos_sales','trg_pos_sales_assign_operational_folio','7','O','b1c0369405d18b32dc683e98e20848083ae02efa24752d028ff19aac533bcfc8'),
  ('public.pos_products','trg_ecommerce_pos_product_committed_stock_projection','17','O','0c8ad106b1492fe145c9f2c63d3c77281fac28cd59e7cca6fba2c83215c1b6d9'),
  ('public.pos_restaurant_orders','pos_restaurant_orders_paid_sale_id_immutable_v1','19','O','62ca60df5ee968247b5783331c02134e4048e078d03a7024f661db4fca033d45'),
  ('public.pos_restaurant_orders','pos_restaurant_orders_pos_cancellation_terminal_v1','19','O','34079af64879ac155a64a243f631db35e7aee455df4e9a437d7e1ce226db6145'),
  ('public.pos_idempotency_keys','restaurant_upsert_insert_witness_v1','5','O','da8a46dee569213e1ae8a11cb0a2e6cfaceb59888699453098a48a65f8e9ccfe'),
  ('public.pos_restaurant_orders','restaurant_bridge_terminal_guard_v1','23','O','17eadb13dee6a6ee3f7fc571e153a36fbbe98580ee6da32e5df70ceccee4b1bf'),
  ('public.pos_restaurant_orders','restaurant_bridge_cancel_permit_cleanup_v1','21','O','936fb31f0937e1a7220877474244006b8fcebe2525954f28d02c4d804681433e'),
  ('public.pos_customers','pos_fin01_guard_qa_write_v2','31','O','35f6ce6c86d744fda36c5bfefa977b221cb41b043502e07188346eb9362a2eac'),
  ('public.pos_customer_ledger','pos_fin01_guard_qa_write_v2','31','O','35f6ce6c86d744fda36c5bfefa977b221cb41b043502e07188346eb9362a2eac'),
  ('public.pos_sales','pos_fin01_guard_qa_write_v2','31','O','35f6ce6c86d744fda36c5bfefa977b221cb41b043502e07188346eb9362a2eac'),
  ('public.pos_sale_items','pos_fin01_guard_qa_write_v2','31','O','35f6ce6c86d744fda36c5bfefa977b221cb41b043502e07188346eb9362a2eac'),
  ('public.pos_sale_payments','pos_fin01_guard_qa_write_v2','31','O','35f6ce6c86d744fda36c5bfefa977b221cb41b043502e07188346eb9362a2eac'),
  ('public.pos_cash_sessions','pos_fin01_guard_qa_write_v2','31','O','35f6ce6c86d744fda36c5bfefa977b221cb41b043502e07188346eb9362a2eac'),
  ('public.pos_cash_movements','pos_fin01_guard_qa_write_v2','31','O','35f6ce6c86d744fda36c5bfefa977b221cb41b043502e07188346eb9362a2eac'),
  ('public.pos_financial_operations','pos_fin01_guard_qa_write_v2','31','O','35f6ce6c86d744fda36c5bfefa977b221cb41b043502e07188346eb9362a2eac'),
  ('public.pos_products','trg_pharmacy_stage1_product_write_guard','23','O','e9518043134ccacb086b10abbd867827f0cb992e8e1030376eada3c5e978215d'),
  ('public.pos_sale_items','trg_pharmacy_stage1_sale_item_guard','23','O','ab45ceb28b2e57d532577de70c6182c8517866d5ccb622eb1fa1d6209fe4f7be'),
  ('public.pos_sale_items','trg_pharmacy_stage3_dispense_insert','5','O','34c74ad66310dafba7a221d94e0e48e43cab15fcfc16166ec61718870a972829'),
  ('public.pos_sale_items','trg_pharmacy_stage3_batch_update','17','O','d050a76e67095ae0452cf336d69ef3dbdbb7422c7b07226a93ea2ba9fc3ee707'),
  ('public.pos_sale_items','trg_pharmacy_stage3_final_batch','5','O','d0dcde61f92c6a54c99372ca25ea4798e88c967b73778a1a7cfeaa2a2b8050a8'),
  ('public.pos_products','trg_pos_products_guard_recipe_references_v1','31','O','bd95465a6d04ba558962f8e68d2ffd1b73f479738e8eab7ca342dc93a4bf74d6'),
  ('public.pos_products','trg_far_001_pharmacy_classification_stock','23','O','1a1251409d250ac14e087ce26b201e240585e01010e83c4564a6fb2ccd817fab'),
  ('public.pos_sale_items','trg_far_001_pharmacy_sale_inventory','5','O','fa3de4f4b6481c5ee6867d4845cb4ce40acc8e94a11d871dad6b741019546d36'),
  ('public.pos_product_batches','trg_far_001_pharmacy_batch_increase','21','O','21fb92aebef1bf41b9a3fed2e20326f0b92a7c3487ee2edbc815b69d7b685e33'),
  ('public.pos_product_batches','trg_far_001_pharmacy_batch_identity','23','O','5865df8159ce7f1dbc140ff6062eef2307da6a50fca68d10f3eac1412c587d41'),
  ('public.pos_products','pos_products_pharmacy_composition_write_guard_v1','23','O','f2c21abc8a3ffcecb6b5da747c3b9a9c2b7920fa9b7e6fa5cee5872309fff083'),
  ('public.pos_products','pos_products_pharmacy_laboratory_write_guard_v1','23','O','c60d8de62f901a6ca2ab0638a6e66d9d412b57186b136571025de7bed657ba87'),
  ('public.pos_sale_items','pos_sale_items_laboratory_snapshot_v1','7','O','9ab4640aefeb567f16368571b16adea72a19b7e27403626a466a6eed60c72e08'),
  ('public.pos_inventory_movements','pos_inventory_movements_laboratory_snapshot_v1','7','O','9ab4640aefeb567f16368571b16adea72a19b7e27403626a466a6eed60c72e08'),
  ('public.pos_product_batches','trg_far_cost_guard_batch_metadata_v1','23','O','c43b1f37dab7ab4972d90747f8409846ec7139e4e77e7e645a16325e34fac371'),
  ('public.pos_sale_items','trg_far_cost_guard_sale_item_insert_v1','7','O','9c4cedf6415c1580e4e55ed727c517a968b03ad34a4a8cabdefaba4f6c8fadfe'),
  ('public.pos_sales','zz_pos_ecom_shadow_sale_guard_v1','31','O','e36a9a50615973ed23f4ffb52c47819b11a75fe57556bd0393df76fb4b165a8a'),
  ('public.pos_products','trg_ecommerce_product_share_source_change_revision','25','O','75041bc19e7e8274ec72245a2c9b626dc1d144642b4a78e766741284261771c8'),
  ('public.pos_products','storage_image_upload_reference_guard','23','O','457ea17721efce141d649157a71f6760fa3a0bfc693ea9cf9b7fdba0bb672e7d'),
  ('public.pos_sales','pos_loyalty_reverse_cancelled_cloud_sale_v1','17','O','be333a81daf4199a3f12d0f22ecdafa5e7426b4473eabd01bc50d0cc2ed84d0f'),
  ('private.pos_loyalty_programs','pos_loyalty_guard_active_fin01_v2_v1','23','O','2665f9b957533e4e4d06d1d6a9988c202cc5dfa254251465b8e2f48588ebdff0'),
  ('public.pos_customers','pos_fin01_guard_qa_write_v2_z_existing_cutover_v1','31','O','f3569a76fa9b0c2b22a4ce875c157cb0bd3a7e2dfb42a1aa209629bb79821aaa'),
  ('public.pos_customer_ledger','pos_fin01_guard_qa_write_v2_z_existing_cutover_v1','31','O','f3569a76fa9b0c2b22a4ce875c157cb0bd3a7e2dfb42a1aa209629bb79821aaa'),
  ('public.pos_sales','pos_fin01_guard_qa_write_v2_z_existing_cutover_v1','31','O','f3569a76fa9b0c2b22a4ce875c157cb0bd3a7e2dfb42a1aa209629bb79821aaa'),
  ('public.pos_sale_items','pos_fin01_guard_qa_write_v2_z_existing_cutover_v1','31','O','f3569a76fa9b0c2b22a4ce875c157cb0bd3a7e2dfb42a1aa209629bb79821aaa'),
  ('public.pos_sale_payments','pos_fin01_guard_qa_write_v2_z_existing_cutover_v1','31','O','f3569a76fa9b0c2b22a4ce875c157cb0bd3a7e2dfb42a1aa209629bb79821aaa'),
  ('public.pos_cash_sessions','pos_fin01_guard_qa_write_v2_z_existing_cutover_v1','31','O','f3569a76fa9b0c2b22a4ce875c157cb0bd3a7e2dfb42a1aa209629bb79821aaa'),
  ('public.pos_cash_movements','pos_fin01_guard_qa_write_v2_z_existing_cutover_v1','31','O','f3569a76fa9b0c2b22a4ce875c157cb0bd3a7e2dfb42a1aa209629bb79821aaa'),
  ('public.pos_financial_operations','pos_fin01_guard_qa_write_v2_z_existing_cutover_v1','31','O','f3569a76fa9b0c2b22a4ce875c157cb0bd3a7e2dfb42a1aa209629bb79821aaa'),
  ('private.pos_fin01_qa_pilots_v2','pos_fin01_existing_cutover_protocol_guard_v1','19','O','02046f990f93b64d984d93efb2efa8132d8c5b18f65e01970edeb10fdf99b949'),
  ('private.pos_loyalty_programs','pos_loyalty_pin_budget_timezone_v1','23','O','0389f09d42bb18ced376b8331a3231e74321e2aeb3ba789f27f5a4e115cd98ea')
), protected(rel) as (values
  ('public.pos_financial_operations'),
  ('public.pos_sales'),
  ('public.pos_sale_items'),
  ('public.pos_sale_payments'),
  ('public.pos_cash_movements'),
  ('public.pos_inventory_movements'),
  ('public.pos_customer_ledger'),
  ('public.pos_idempotency_keys'),
  ('public.pos_sale_audit_events'),
  ('private.pos_loyalty_entries'),
  ('public.pos_folio_sequences'),
  ('public.pos_cash_sessions'),
  ('public.pos_product_batches'),
  ('public.pos_products'),
  ('public.pos_customers'),
  ('private.pos_loyalty_accounts'),
  ('private.pos_loyalty_period_budgets'),
  ('private.pos_loyalty_rights_lots'),
  ('private.pos_loyalty_redemption_allocations'),
  ('public.pos_sale_cancellations')
), helpers(name,body_hash,definer) as (values
  ('s41_admit','989f157ff8bf4dac64b8487af4b183077a23fc568a24e1bda05facfebf381db9',true),
  ('s41_command','1fc90bbc25d74425b92d8e6dbcab45b2ab58c45eaa24ed5fc6b0f2e20b457506',true),
  ('s41_identity_matches','eaa768e751d8485c40af2c7e75c98d726c5a111f0169f450921727e29ebf0c44',false),
  ('s41_leaf','6c0377abbee4b5f9d99f61ab8d332e0e12143b60baec1ba103a8408feebd0b85',true),
  ('s41_license_gate','ffbc010595d996c43e8828cac9cc6300d5c3b4f2290c1fc3ee425fb64a2a0462',true),
  ('s41_preserve','8963b6554c8df5d769eb53ffd6950e58fb10be22454c53b02c3e41df129ca34d',true),
  ('s41_reserved_identity','8bc0674557274f249d1ee1bb13cc469732690f12b2e61c1e6fb155c5504973b8',false),
  ('s41_switch','014f8e2eb682031f7238497d74072dc289d0bad14d1921e62a19e4cb7dbbcad5',true)
), expected_new_triggers(rel,name,flags,fn) as (
  select rel,'zz_s41_leaf',29,'s41_leaf' from protected
  union all select rel,'s41_truncate',34,'s41_preserve' from protected
  union all select rel,'aa_s41_admit',31,'s41_leaf' from protected
    where rel in ('public.pos_sales','public.pos_idempotency_keys','public.pos_financial_operations')
  union all values
    ('private.s41_witness','s41_scope_end',5,'s41_preserve'),
    ('private.s41_settlement','s41_domain_end',5,'s41_preserve'),
    ('private.s41_attempt','s41_terminal',31,'s41_preserve'),
    ('private.s41_cohort','s41_sticky',27,'s41_preserve'),
    ('private.s41_attempt','s41_no_truncate',34,'s41_preserve'),
    ('private.s41_cohort','s41_no_truncate',34,'s41_preserve'),
    ('public.licenses','s41_license_gate',5,'s41_license_gate')
), state as (select exists(select from candidate) applied)
select
  (select encode(sha256(convert_to(string_agg(jsonb_build_array(version,name,statements)::text,
    chr(10) order by version),'UTF8')),'hex') from history) as baseline_ledger,
  (select count(*)=414 from history)
  and exists(select from catalog_release where name='loy_exclusions_catalog_01'
    and encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex')='09c0312308d672bdc77d36d68605e6cd758ecb70e12d8dae8373ec995684f774')
  and exists(select from supabase_migrations.schema_migrations where version='20261230133000'
    and name='loy_policy_closed_guard_01'
    and encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex')='24f820b1829f850415b54b6f1f6509952be39689f155e016ee7134081bf5efc9')
    as baseline_ok,
  not exists(select from bindings cross join state where oid is null or proowner<>'postgres'::regrole
    or (guard is not null and (
      (strpos(prosrc,guard)>0) is distinct from applied
      or encode(sha256(convert_to(replace(replace(replace(pg_get_functiondef(oid),guard,''),chr(13),''),'RETURNS pos_financial_operations','RETURNS public.pos_financial_operations'),'UTF8')),'hex')<>definition_hash))
    or prosecdef<>definer::boolean or encode(sha256(convert_to(replace(case when guard is null then prosrc else replace(prosrc,guard,'') end,chr(13),''),'UTF8')),'hex')<>body_hash
    or roles<>coalesce((select string_agg(mark,'' order by strpos('AUS',mark)) from
       (values ('anon','A'),('authenticated','U'),('service_role','S')) a(r,mark)
       where has_schema_privilege(r,pronamespace,'USAGE') and has_function_privilege(r,oid,'EXECUTE')),'-'))
  and not exists(select from old_triggers e left join pg_trigger t on t.tgrelid=to_regclass(e.rel)
    and t.tgname=e.name left join pg_proc p on p.oid=t.tgfoid
    where t.oid is null or t.tgenabled::text<>mode or t.tgtype::text<>flags
      or encode(sha256(convert_to(replace(p.prosrc,chr(13),''),'UTF8')),'hex')<>body)
  and not exists(select from protected cross join state cross join
    (values('anon'),('authenticated'),('service_role')) roles(r)
    cross join (values('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('TRIGGER')) privileges(priv)
    left join lateral (select * from pg_class where oid=to_regclass(rel)) c on true
    where c.oid is null or c.relowner<>'postgres'::regrole or
      (has_table_privilege(r,c.oid,priv) or case when priv in ('INSERT','UPDATE')
       then has_any_column_privilege(r,c.oid,priv) else false end)
        is distinct from (not applied and rel like 'public.%' and r='service_role'))
    as writers_ok,
  (select case when applied then
    (select count(*)=8 from pg_proc where pronamespace='private'::regnamespace and left(proname,4)='s41_')
    and
    (select count(*)=8 from pg_proc p where pronamespace='private'::regnamespace
      and proconfig=array['search_path=""']::text[] and left(proname,4)='s41_' and proowner='postgres'::regrole and not exists(
        select from (values('anon'),('authenticated'),('service_role')) a(r)
        where has_function_privilege(r,p.oid,'EXECUTE')))
    and not exists(select from helpers h where not exists(select from pg_proc p
      where p.pronamespace='private'::regnamespace and p.proname=h.name and p.prosecdef=h.definer
        and encode(sha256(convert_to(replace(p.prosrc,chr(13),''),'UTF8')),'hex')=h.body_hash))
    and not exists(select from expected_new_triggers e where not exists(
      select from pg_trigger t join pg_proc p on p.oid=t.tgfoid
      where t.tgrelid=to_regclass(e.rel) and t.tgname=e.name and t.tgenabled='O'
        and p.pronamespace='private'::regnamespace and p.proname=e.fn and t.tgtype=e.flags))
    and (select count(*)=4 from pg_class c where relnamespace='private'::regnamespace
      and relkind='r' and relname in ('s41_attempt','s41_cohort','s41_witness','s41_settlement') and relowner='postgres'::regrole
      and not exists(select from (values('anon'),('authenticated'),('service_role')) a(r)
        where has_table_privilege(r,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
          or has_any_column_privilege(r,c.oid,'SELECT,INSERT,UPDATE')))
    and exists(select from pg_attribute a where a.attrelid=to_regclass('private.s41_attempt')
      and a.attname='order_id' and a.atttypid='uuid'::regtype and a.attnotnull and not a.attisdropped)
    and exists(select from pg_constraint c where c.conrelid=to_regclass('private.s41_attempt')
      and c.conname='s41_attempt_license_id_order_id_generation_key' and c.contype='u'
      and pg_get_constraintdef(c.oid)='UNIQUE (license_id, order_id, generation)')
    and (select count(*)=4 from pg_attribute a where a.attrelid=to_regclass('private.s41_cohort')
      and a.attname in ('license_id','enrolled','enabled','changed_at') and not a.attisdropped)
    -- Parse the fixed, aggregate-only check only after installation.
    and case when to_regclass('private.s41_attempt') is not null
        and to_regclass('private.s41_witness') is not null and to_regclass('private.s41_settlement') is not null
        and to_regclass('private.s41_cohort') is not null then
      xmlexists('/table/row/ok[text()="1"]' passing by value query_to_xml($audit$
        select 1 as ok where not exists(
          select from public.licenses l full join private.s41_cohort c on c.license_id=l.id
          where l.id is null or c.license_id is null or c.enrolled is not false or c.enabled is not false)
          and not exists(select from private.s41_attempt)
          and not exists(select from private.s41_witness)
          and not exists(select from private.s41_settlement)
      $audit$,false,false,'')) else false end
    else not exists(select from pg_class where relnamespace='private'::regnamespace and left(relname,4)='s41_')
      and not exists(select from pg_proc where pronamespace='private'::regnamespace and left(proname,4)='s41_')
    end from state) as authority_ok,
  case when not exists(select from candidate) then 'pending'
    when (select name from candidate)='pos_direct_authority_s41'
      then (select encode(sha256(convert_to(array_to_json(statements)::text,'UTF8')),'hex') from candidate)
    else 'invalid' end as candidate_sql;
