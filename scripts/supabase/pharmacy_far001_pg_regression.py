#!/usr/bin/env python3
"""Run the FAR-001 migration and focused tests in a fresh PostgreSQL 17 container.

Authentication, catalog projection and movement helper functions are fixtures.
The receipt transaction, batch guards and sale-line guard are the migration code.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import time

root = Path(__file__).resolve().parents[2]
migrations = root / "supabase/migrations"
fixtures = root / "scripts/supabase/fixtures"
stage2 = (migrations / "20261111230000_pharmacy_stage2_inventory_authority.sql").read_text()
migration = (migrations / "20261118043658_far_001_pharmacy_receipt_authority.sql").read_text()

def stage2_function(name, delimiter="$$"):
    start = stage2.lower().index("create or replace function " + name + "(")
    opening = stage2.index(delimiter, start)
    closing = stage2.index(delimiter, opening + len(delimiter))
    return stage2[start:closing + len(delimiter)] + ";"

container = subprocess.check_output([
    "docker", "run", "--detach", "--rm", "--env", "POSTGRES_HOST_AUTH_METHOD=trust",
    "postgres:17-alpine"
], text=True, timeout=120).strip()

def sql(statement, *, check=True):
    return subprocess.run(
        ["docker", "exec", "-i", container, "psql", "-XAt", "-h", "127.0.0.1", "-U", "postgres", "-v", "ON_ERROR_STOP=1"],
        input=statement, text=True, capture_output=True, check=check, timeout=30
    )

try:
    for _ in range(60):
        if sql("select 1;", check=False).returncode == 0:
            break
        time.sleep(0.5)
    else:
        raise RuntimeError("PostgreSQL container did not become ready")

    setup = (fixtures / "pharmacy_far001_schema.sql").read_text()
    setup += "\n" + "\n".join(stage2_function("private.pharmacy_stage2_" + name) for name in [
        "business", "protected_product", "validate_receipt"
    ])
    setup += "\n" + stage2_function("public.pos_add_inventory_entry", "$function$")
    sql(setup + "\n" + migration + "\n" + (fixtures / "pharmacy_far001_cases.sql").read_text())
    print("PASS isolated receipt, lot rejection, ACL, rollback and sale-line tests")

    # A request aborted before COMMIT leaves no effects. Reuse its original key.
    timed_out = sql("""
      begin;
      select public.far001_test_receipt('timeout', lot=>'LOT-TIMEOUT');
      set local statement_timeout='50ms';
      select pg_sleep(1);
      commit;
    """, check=False)
    assert "canceling statement due to statement timeout" in timed_out.stderr, timed_out.stderr
    assert sql("select count(*) from public.pos_inventory_movements where idempotency_key='timeout';").stdout.strip() == "0"
    assert sql("select public.far001_test_receipt('timeout', lot=>'LOT-TIMEOUT')->>'success';").stdout.strip() == "true"

    # Discard the response of a committed transaction, then retry from another connection.
    sql("select public.far001_test_receipt('lost-response', lot=>'LOT-LOST');")
    assert sql("select public.far001_test_receipt('lost-response', lot=>'LOT-LOST')->>'success';").stdout.strip() == "true"
    assert sql("select count(*) from public.pos_inventory_movements where idempotency_key='lost-response';").stdout.strip() == "1"

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(sql, "begin; select public.far001_test_receipt('same-key', lot=>'LOT-SAME'); select pg_sleep(0.5); commit;")
        second = pool.submit(sql, "select public.far001_test_receipt('same-key', lot=>'LOT-SAME')->>'success';")
        first.result()
        assert second.result().stdout.strip() == "true"
    assert sql("select count(*) from public.pos_inventory_movements where idempotency_key='same-key';").stdout.strip() == "1"

    with ThreadPoolExecutor(max_workers=2) as pool:
        calls = [pool.submit(sql, f"select public.far001_test_receipt('competing-{n}', "
                            f"lot=>'LOT-COMPETING', device=>'00000000-0000-0000-0000-00000000000{n + 1}');",
                             check=False)
                 for n in (1, 2)]
        results = [call.result() for call in calls]
    assert sorted(result.returncode for result in results) == [0, 3], results
    assert any("PHARMACY_EXISTING_BATCH_REQUIRED" in result.stderr for result in results)
    assert sql("select count(*) from public.pos_product_batches where manufacturer_batch_id='LOT-COMPETING';").stdout.strip() == "1"
    print("PASS isolated timeout before commit, lost response after commit and concurrent connections")
    # The original financial migration's pharmacy predicate is a fixture here.
    sql("""create function private.far001_financial_pharmacy(p_license_id uuid)
    returns boolean language sql stable set search_path = '' as $$
      select exists (select 1 from public.business_profiles b where b.license_id=p_license_id
        and 'farmacia'::public.business_category=any(b.business_type))
    $$;""")
    sql((fixtures / "pharmacy_far_cost_checkout_dependencies.sql").read_text())
    # Exercise the real parent projection for receipts and cost assertions.
    catalog = (migrations / "20260624013300_fase2_productos_catalogo_cloud.sql").read_text()
    start = catalog.index("create or replace function private.recalculate_pos_product_projection(")
    sql(catalog[start:catalog.index("$$;", start) + 3])
    sql((migrations / "20261208234500_far_cost_authority_01.sql").read_text()
        + "\n" + (migrations / "20261226164442_pharmacy_batch_receipt_01.sql").read_text()
        + "\n" + (migrations / "20261226170721_pharmacy_parent_cost_projection.sql").read_text())
    start = catalog.index("create or replace function private.normalize_pos_sku_key(")
    sql(catalog[start:catalog.index("$$;", start) + 3])
    calendar = (migrations / "20261207232757_20261207120000_cad_reliability_01.sql").read_text()
    sql("alter table public.business_profiles add column timezone text, add column updated_at timestamptz;"
        + calendar[calendar.index("create or replace function private.pos_cad_business_timezone"):
                   calendar.index("do $verify_shelf_life_helpers$")])
    sql(stage2_function("public.pos_upsert_product_batch", "$function$")
        + "\n" + stage2_function("private.pharmacy_stage2_guard_batch_upsert")
        + "\n" + stage2_function("public.pos_upsert_product_batch_unlimited", "$function$")
        + "\n" + (migrations / "20261227120000_gen_batch_receipt_guards_01.sql").read_text()
        + "\n" + (fixtures / "pharmacy_parent_cost_cases.sql").read_text()
        + "\n" + (fixtures / "pharmacy_batch_receipt_cases.sql").read_text()
        + "\n" + (fixtures / "pharmacy_far_cost_authority_cases.sql").read_text()
        + "\n" + (fixtures / "generic_batch_receipt_cases.sql").read_text())
    with ThreadPoolExecutor(max_workers=2) as pool:
        calls = [pool.submit(sql, f"select public.generic_receive('race-{i}',null,1,90,'{code}');", check=False)
                 for i, code in enumerate(['Lot  C', ' lot c '])]
        results = [call.result() for call in calls]
    assert sorted(result.returncode for result in results) == [0, 3], results
    assert any("PHARMACY_EXISTING_BATCH_REQUIRED" in result.stderr for result in results), results
    print("PASS concurrent generic receipts and batch guards")
    print("PASS isolated pharmacy multilot projection and cost authority scenarios")
    print(sql("""select proname,md5(prosrc) from pg_proc where pronamespace='private'::regnamespace
      and proname in ('far_001_add_inventory_entry','recalculate_pos_product_projection',
                      'pos_requires_commercial_variant') order by proname;""").stdout.strip())
except subprocess.CalledProcessError as error:
    print(error.stderr)
    raise
finally:
    subprocess.run(["docker", "stop", container], check=True, capture_output=True, timeout=30)
