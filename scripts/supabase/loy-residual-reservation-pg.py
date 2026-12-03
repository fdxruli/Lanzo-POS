"""Run the canonical writer bodies and candidate on a synthetic PostgreSQL schema.

Use psql with an isolated service (PGHOST/PGPORT/etc.), or pass a psql command
such as docker exec -i <isolated-container> psql -U postgres.
"""
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "supabase/migrations"
BASE = next(MIGRATIONS.glob("20260910075733*")).read_text()
CANDIDATE = next(MIGRATIONS.glob("*_loy_fix_residual_ecommerce_reservation_sync.sql"))

def definition(name):
    return re.search(
        rf"create or replace function private\.{name}\(.*?\$function\$;",
        BASE, re.DOTALL
    )[0]

command = sys.argv[1:] or ["psql"]
fixture = (ROOT / "supabase/tests/loy_residual_ecommerce_reservation_sync.sql").read_text()
schema, assertions = fixture.split("-- INSTALL WRITERS HERE\n")
sql = "\n".join([
    "begin;", schema,
    definition("ecommerce_reserve_order_item_stock"),
    definition("ecommerce_finalize_order_stock_reservations"),
    CANDIDATE.read_text(),
    assertions, "rollback;"
])
subprocess.run([*command, "-X", "-v", "ON_ERROR_STOP=1"], input=sql, text=True, check=True)
