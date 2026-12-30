insert into public.licenses(id,license_key) values
  ('10000000-0000-4000-8000-000000000010','concurrent-used-tenant');
insert into private.pos_fin01_qa_pilots_v2(license_id,protocol,generation) values
  ('10000000-0000-4000-8000-000000000010',1,1);
insert into private.pos_loyalty_programs(license_id,program_key,status,current_policy_version) values
  ('10000000-0000-4000-8000-000000000010','pharmacy.wallet','suspended',2);
insert into public.license_devices(id,license_id,device_fingerprint,is_active,device_mode,device_role) values
  ('20000000-0000-4000-8000-000000000010','10000000-0000-4000-8000-000000000010','concurrent-fingerprint-a',true,'shared','admin'),
  ('20000000-0000-4000-8000-000000000011','10000000-0000-4000-8000-000000000010','concurrent-fingerprint-b',true,'shared','staff');
insert into public.pos_cash_sessions(id,license_id,device_id,actor_key,cash_station_id,status) values
  ('concurrent-session-a','10000000-0000-4000-8000-000000000010','20000000-0000-4000-8000-000000000010','admin:concurrent-a','concurrent-station-a','open'),
  ('concurrent-session-b','10000000-0000-4000-8000-000000000010','20000000-0000-4000-8000-000000000011','staff:concurrent-b','concurrent-station-b','open');
insert into public.pos_financial_operations(license_id,idempotency_key,request_hash,request_contract_version,operation_type,
  verified_actor_key,verified_device_id,verified_cash_session_id,verified_cash_station_id,canonical_request,status,response_payload,completed_at)
values('10000000-0000-4000-8000-000000000010','concurrent-baseline','sha256:'||repeat('a',64),1,'sale.cashier_inventory',
  'admin:concurrent-a','20000000-0000-4000-8000-000000000010','concurrent-session-a','concurrent-station-a',
  '{"sale":{"id":"concurrent-baseline-sale"}}','completed','{"success":true}',clock_timestamp());
