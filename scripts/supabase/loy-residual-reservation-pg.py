"""Run the canonical writer bodies and candidate on a synthetic PostgreSQL schema.

Use psql with an isolated service (PGHOST/PGPORT/etc.), or pass a psql command
such as docker exec -i <isolated-container> psql -U postgres.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "supabase/migrations"
BASE = next(MIGRATIONS.glob("20260910075733*")).read_text()
CONVERSION = next(MIGRATIONS.glob("20260713061218*")).read_text()
CANDIDATE = next(MIGRATIONS.glob("*_loy_fix_residual_ecommerce_reservation_sync.sql"))

def definition(name):
    return re.search(
        rf"create or replace function private\.{name}\(.*?\$function\$;",
        BASE, re.DOTALL
    )[0]

race = "--race" in sys.argv[1:2]
command = (sys.argv[2:] if race else sys.argv[1:]) or ["psql"]
psql = [*command, "-X", "-v", "ON_ERROR_STOP=1"]
fixture = (ROOT / "supabase/tests/loy_residual_ecommerce_reservation_sync.sql").read_text()
schema, assertions = fixture.split("-- INSTALL WRITERS HERE\n")
writers = "\n".join([
    schema,
    definition("ecommerce_reserve_order_item_stock"),
    definition("ecommerce_finalize_order_stock_reservations"),
    CANDIDATE.read_text(),
    (ROOT / "supabase/tests/fixtures/loy-residual/ecommerce-create-order-effective.sql").read_text(),
    definition("ecommerce_order_reservation_lifecycle_trigger"),
    definition("ecommerce_require_fulfillment_reservation_trigger"),
    re.search(
        r"create or replace function private\.ecommerce_complete_pos_conversion_authorized_v1\(.*?\n\$\$;",
        CONVERSION, re.DOTALL
    )[0],
    """create trigger ecommerce_orders_require_fulfillment_reservation
    before update of status, fulfillment_status, pos_conversion_status, converted_sale_id on public.ecommerce_orders
    for each row execute function private.ecommerce_require_fulfillment_reservation_trigger();
    create trigger ecommerce_orders_stock_reservation_lifecycle
    after update of status, fulfillment_status, pos_conversion_status on public.ecommerce_orders
    for each row execute function private.ecommerce_order_reservation_lifecycle_trigger();"""
])

def run(sql, *, capture=False):
    return subprocess.run(psql, input=sql, text=True, check=True, capture_output=capture, timeout=30)

run(f"begin;\n{writers}\n{assertions}\nrollback;")

if race:
    seed = (ROOT / "supabase/tests/loy_residual_reservation_race.sql").read_text()
    run(f"""begin;
    do $guard$ begin
      if current_database() <> 'loy_residual_reservation'
        or exists (select 1 from pg_tables where schemaname = 'public') then
        raise exception 'DISPOSABLE_RESERVATION_DATABASE_REQUIRED';
      end if;
    end $guard$;
    {writers}
    {seed}
    commit;""")
    first = "00000000-0000-0000-0000-000000000003"
    second = "00000000-0000-0000-0000-000000000004"
    with ThreadPoolExecutor(max_workers=2) as pool:
        with subprocess.Popen(
            [*psql, "-At"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        ) as winner:
            winner.stdin.write(
                f"begin; select private.ecommerce_reserve_order_item_stock('{first}');"
                "select 'stock locked';\n"
            )
            winner.stdin.flush()
            if not any(line.strip() == "stock locked" for line in winner.stdout):
                raise RuntimeError("First writer did not reserve inventory")
            loser = pool.submit(run, f"""set application_name = 'loy_residual_stock_race';
                do $race$ begin
                  perform private.ecommerce_reserve_order_item_stock('{second}');
                  raise exception 'SECOND_WRITER_OVERCOMMITTED';
                exception when sqlstate 'P0001' then
                  if sqlerrm <> 'ECOMMERCE_INSUFFICIENT_STOCK' then raise; end if;
                end $race$;""")
            try:
                for _ in range(50):
                    probe = subprocess.run(
                        [*psql, "-At"], text=True, capture_output=True, check=True,
                        input="""select count(*) from pg_stat_activity
                          where application_name = 'loy_residual_stock_race'
                            and wait_event_type = 'Lock';""", timeout=5
                    )
                    if probe.stdout.strip() == "1":
                        break
                    time.sleep(0.1)
                else:
                    raise RuntimeError("Second writer did not wait for the inventory lock")
            finally:
                winner.stdin.write("commit;\n")
                winner.stdin.close()
            if winner.wait(timeout=10) != 0:
                raise RuntimeError("First writer failed to commit")
            loser.result()

    run("""do $verify$ begin
      assert (select count(*) = 1 from ecommerce_order_inventory_reservations where status = 'reserved');
      assert (select stock = 1 and committed_stock = 1 and server_version = 2
        from pos_products where id = 'race-item');
      assert (select count(*) = 1 from catalog_events where transition = 'reserved');
    end $verify$;""")
