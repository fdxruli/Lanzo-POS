import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const migration = await readFile(
  new URL('../../supabase/migrations/20261216031734_backend_authority_safe_defaults_v1.sql', import.meta.url),
  'utf8'
);
const fixture = await readFile(
  new URL('../../supabase/tests/fixtures/backend-authority-default-privileges.sql', import.meta.url),
  'utf8'
);

test('migration revokes only PUBLIC execute for future postgres-owned functions', () => {
  assert.match(
    migration,
    /ALTER DEFAULT PRIVILEGES FOR ROLE postgres\s+REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;/i
  );
  assert.doesNotMatch(migration, /\b(DROP|DELETE|TRUNCATE|UPDATE|INSERT)\b/i);
  assert.doesNotMatch(migration, /REVOKE\s+ALL\s+ON\s+ALL/i);
});

test('PostgreSQL fixture proves existing ACL compatibility and future object defaults', () => {
  assert.match(fixture, /backend_authority_existing_default_function/);
  assert.match(fixture, /backend_authority_existing_explicit_function/);
  assert.match(fixture, /backend_authority_new_default_function/);
  assert.match(fixture, /backend_authority_new_default_table/);
  assert.match(fixture, /backend_authority_new_default_sequence/);
  assert.match(fixture, /has_function_privilege\(\s*'service_role'/);
  assert.match(fixture, /has_table_privilege\(\s*'service_role'/);
  assert.match(fixture, /has_sequence_privilege\(\s*'service_role'/);
  assert.match(fixture, /\\ir \.\.\/\.\.\/migrations\/20261216031734_backend_authority_safe_defaults_v1\.sql/);
});
