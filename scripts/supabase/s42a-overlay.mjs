import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { directRelease, spec as previous } from './s41-overlay.mjs';

const digest = (input) => createHash('sha256').update(input).digest('hex');
export const spec = Object.freeze({
  package: 'pos_direct_gateway_s42a',
  project: previous.project,
  candidateFile: '20270101023000_pos_direct_gateway_s42a.sql',
  candidateSha256: '675bfc9d37178d94fe906ed232c3dcd2f3e28e81b25bb4f45d65d34f7f68986c',
  candidateVersion: '20270101023000',
  expectedVersions: '20270101023000'
});

export function compileProbe(prior) {
  assert.equal(digest(prior), '84868a486fc9ab39a68a8fc075e5a8ebe03d174e4916d0f37f444798f10fe481');
  const template = readFileSync(new URL('./s42a-catalog-probe.sql', import.meta.url), 'utf8');
  assert.equal(digest(template), '72853bbf2593719a663b689037df911a6b28968cb8cb86e715dbaff6e19952ff');
  const migration = readFileSync(new URL('../../supabase/migrations/' + spec.candidateFile, import.meta.url), 'utf8');
  assert.equal(digest(migration), spec.candidateSha256);
  const signatures = [
    'private.s42_sku_digest(public.pos_products)',
    'private.s42_batch_stock_evidence(uuid,text,text,numeric,numeric)',
    'private.s42_cash(uuid,jsonb,jsonb)',
    'private.s42_identity(private.s41_attempt)',
    'public.pos_direct_v1(text,text,text,text,integer,text,jsonb)'
  ];
  const bodies = Array.from(migration.matchAll(/as \$\$([\s\S]*?)\$\$;/gu), (match) => digest(match[1]));
  assert.equal(bodies.length, signatures.length);
  const bindings = signatures
    .map((name, i) => "('" + name + "','" + bodies[i] + "'," + name.startsWith('public.') + ')')
    .join(',\n');
  // S41 pins the shared consumer. Require its exact replacement only after installation.
  const consumer = "'0585bffa8ccc23fe2033c746a5e78c97e3ff3b512af9afe7ab8d2370ec6035e8'";
  assert.equal(prior.split(consumer).length, 2);
  prior = prior.replace(consumer, "(case when exists(select from supabase_migrations.schema_migrations where version='20270101023000') then '4fcba044df578967b46200f348caefdbcd2691fa855ec760b9c792bcf193f237' else " + consumer + " end)");
  return template
    .replace('/*BODIES*/', () => bindings)
    .replace('/*S41*/', () =>
      prior.trim().slice(0, -1).replace('where version not in (', "where version not in ('20270101023000', ")
    );
}

export const { release, checkHistory, checkProbe, proof, verifyProof, validateDispatch } = directRelease({
  spec,
  compileProbe,
  verifyInstalled: true,
  historySize: 417,
  proofPrefix: 'POS_DIRECT_GATEWAY_S42A_PROOF:',
  baselineVersionsPin: '1bee3ffa942db7a62bf6ed95871f21dce8f373b0b7432c8161ab20852e3da953'
});

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(release(process.env));
