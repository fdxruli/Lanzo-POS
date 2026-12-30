-- Fixture-only classification cases for ECOM-PRODUCT-SHARE-02.
-- Builds composite values in memory; no real product, license, or catalog rows are written.
begin;

do $test$
declare
  v_fixture record;
  v_source public.pos_products%rowtype;
  v_actual text;
begin
  for v_fixture in
    select * from (values
      (
        'confirmed commercial other',
        '{"kind":"other","status":"confirmed"}'::jsonb,
        'otc'::text, false, 'candidate'::text
      ),
      (
        'confirmed other with contradictory fraction',
        '{"kind":"other","status":"confirmed","fraction":"VI"}'::jsonb,
        'otc'::text, false, 'classification_contradictory'::text
      ),
      (
        'pending other',
        '{"kind":"other","status":"pending"}'::jsonb,
        'otc'::text, false, 'classification_pending'::text
      ),
      (
        'confirmed fraction V OTC',
        '{"kind":"medicine","status":"confirmed","fraction":"V","antibiotic":false}'::jsonb,
        'otc'::text, false, 'candidate'::text
      ),
      (
        'confirmed fraction VI OTC',
        '{"kind":"medicine","status":"confirmed","fraction":"VI","antibiotic":false}'::jsonb,
        'otc'::text, false, 'candidate'::text
      ),
      (
        'fraction IV prescription',
        '{"kind":"medicine","status":"confirmed","fraction":"IV","antibiotic":false}'::jsonb,
        null::text, true, 'prescription_restricted'::text
      ),
      (
        'controlled fraction I',
        '{"kind":"medicine","status":"confirmed","fraction":"I","antibiotic":false}'::jsonb,
        'controlled'::text, true, 'prescription_restricted'::text
      ),
      (
        'antibiotic falsely classified OTC',
        '{"kind":"medicine","status":"confirmed","fraction":"V","antibiotic":true}'::jsonb,
        'otc'::text, false, 'prescription_restricted'::text
      ),
      (
        'fraction V with prescription legacy flag',
        '{"kind":"medicine","status":"confirmed","fraction":"V","antibiotic":false}'::jsonb,
        'otc'::text, true, 'prescription_restricted'::text
      ),
      (
        'unknown product kind',
        '{"kind":"device","status":"confirmed"}'::jsonb,
        null::text, false, 'classification_unknown'::text
      ),
      (
        'missing classification',
        null::jsonb,
        null::text, false, 'classification_unknown'::text
      ),
      (
        'unknown medicine fraction',
        '{"kind":"medicine","status":"confirmed","fraction":"VII"}'::jsonb,
        'otc'::text, false, 'classification_unknown'::text
      ),
      (
        'other with prescription legacy type',
        '{"kind":"other","status":"confirmed"}'::jsonb,
        'prescription'::text, false, 'prescription_restricted'::text
      )
    ) as fixtures(label, pharmacy, prescription_type, requires_prescription, expected_state)
  loop
    v_source := pg_catalog.jsonb_populate_record(
      null::public.pos_products,
      pg_catalog.jsonb_build_object(
        'metadata', case
          when v_fixture.pharmacy is null then '{}'::jsonb
          else pg_catalog.jsonb_build_object('pharmacy', v_fixture.pharmacy)
        end,
        'prescription_type', v_fixture.prescription_type,
        'requires_prescription', v_fixture.requires_prescription
      )
    );
    v_actual := private.ecommerce_product_share_pharmacy_classification_state(v_source);
    if v_actual is distinct from v_fixture.expected_state then
      raise exception 'ECOM_PRODUCT_SHARE_02_CLASSIFICATION: % expected %, got %',
        v_fixture.label, v_fixture.expected_state, v_actual;
    end if;
  end loop;
end;
$test$;

rollback;
