#!/usr/bin/env python3
"""Exercise two real PostgreSQL transactions on a disposable local database.

Requires psql, pre-existing Supabase roles and LOYALTY_FIXTURE_PGURL pointing to
an EMPTY local database named loy_fixture_*. This creates and commits fixture
objects in that database; destroy the disposable database after use. Never use a
production database. This checks the private primitive, not FIN01 integration.
"""
import os
from pathlib import Path
import subprocess
import sys
import time
from urllib.parse import urlparse

url = os.environ.get('LOYALTY_FIXTURE_PGURL', '')
parsed = urlparse(url)
if (parsed.scheme not in ('postgres', 'postgresql') or parsed.hostname not in ('localhost', '127.0.0.1', '::1')
        or not parsed.path.lstrip('/').startswith('loy_fixture_')):
    sys.exit('Requires LOYALTY_FIXTURE_PGURL for a disposable local database named loy_fixture_*')
root = Path(__file__).resolve().parents[3]
fixture = (root / 'scripts/supabase/loyalty/loy-01-lots-fixture.sql').read_text()
setup = fixture.split('do $$\ndeclare\n  v_first uuid;', 1)[0]
setup = setup.replace('\\ir ../../../supabase/migrations/20261217235945_loy_01_wallet_foundation.sql',
                      '\\i ' + str(root / 'supabase/migrations/20261217235945_loy_01_wallet_foundation.sql'))
command = ['psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', url]

def run(sql):
    return subprocess.run(command, input=sql, text=True, capture_output=True, timeout=30)

prepared = run(setup + '\ncommit;\n')
if prepared.returncode:
    sys.exit('Fixture setup failed; use a new empty local database. ' + prepared.stderr)

license_id = '00000000-0000-0000-0000-000000000001'
wallet_id = '00000000-0000-0000-0000-000000000021'
def request(operation, key, delay):
    return (f"begin; select private.loyalty_consume_lots_v1('{license_id}','{wallet_id}',"
            f"'{operation}','{key}',800); select pg_sleep({delay}); commit;\n")

first_env = {**os.environ, 'PGAPPNAME': 'loyalty_fixture_first'}
first = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=first_env)
first.stdin.write(request('00000000-0000-0000-0000-000000000014', 'race-1', 3))
first.stdin.close()
deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    observed = run("select count(*) from pg_stat_activity where application_name='loyalty_fixture_first' and wait_event='PgSleep';\n")
    if observed.returncode == 0 and observed.stdout.strip() == '1':
        break
    if first.poll() is not None:
        sys.exit('First transaction failed before holding the wallet lock: ' + first.stderr.read())
    time.sleep(0.05)
else:
    first.terminate()
    sys.exit('First transaction never reached the lock-holding barrier')
second = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
second.stdin.write(request('00000000-0000-0000-0000-000000000015', 'race-2', 0))
second.stdin.close()
for process in (first, second):
    process.wait(timeout=20)
results = [(process.returncode, process.stderr.read()) for process in (first, second)]
if sorted(code for code, _ in results) != [0, 3] or not any('LOYALTY_INSUFFICIENT_BALANCE' in error for _, error in results):
    sys.exit('Race did not produce one success and one insufficient-balance rejection: ' + repr(results))
check = run("select count(*) || ':' || coalesce(sum(amount_cents),0) from private.loyalty_lot_consumptions;\n")
if check.returncode or check.stdout.strip() != '2:800':
    sys.exit('Unexpected consumption total: ' + check.stdout + check.stderr)
print('PASS: exactly one 800-cent redemption, 800 cents consumed across FEFO lots')
