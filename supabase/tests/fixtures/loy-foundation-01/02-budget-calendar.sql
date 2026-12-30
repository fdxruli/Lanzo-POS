begin;
do $test$
declare
  a uuid := '00000000-0000-0000-0000-000000000001';
  b uuid := '00000000-0000-0000-0000-000000000002';
  zone text;
  sample record;
begin
  foreach zone in array array['UTC','Pacific/Auckland','America/Los_Angeles'] loop
    perform set_config('TimeZone',zone,true);
    for sample in select * from (values
      ('America/Merida','2026-12-31 23:59:59+00'::timestamptz,'2026-12-01'::date),
      ('America/Merida','2027-01-01 00:00:00+00','2026-12-01'),
      ('America/Merida','2027-01-01 05:59:59+00','2026-12-01'),
      ('America/Merida','2027-01-01 06:00:00+00','2027-01-01'),
      ('America/Merida','2027-01-01 06:00:01+00','2027-01-01'),
      ('Asia/Tokyo','2026-12-31 14:59:59+00','2026-12-01'),
      ('Asia/Tokyo','2026-12-31 15:00:00+00','2027-01-01'),
      ('America/New_York','2027-01-01 04:59:59+00','2026-12-01'),
      ('America/New_York','2027-01-01 05:00:00+00','2027-01-01'),
      ('America/New_York','2027-07-01 03:59:59+00','2027-06-01'),
      ('America/New_York','2027-07-01 04:00:00+00','2027-07-01'),
      ('Invalid/Zone','2027-01-01 05:59:59+00','2026-12-01'),
      (null,'2027-01-01 05:59:59+00','2026-12-01')
    ) as cases(tz, instant, expected) loop
      update public.business_profiles set timezone=sample.tz where license_id=a;
      if private.pos_loyalty_budget_month_v1(a,sample.instant) is distinct from sample.expected
        or private.pos_loyalty_budget_month_v1(b,'2027-01-01 00:00+00') is distinct from date '2027-01-01'
      then raise exception 'session %, case %',zone,sample; end if;
    end loop;
  end loop;
end $test$;
rollback;
