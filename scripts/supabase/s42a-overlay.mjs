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
  candidateSha256: '6d1891bff9a923fcb10a14923010ba8ce3faffa067d9856877e5625e2e8ec121',
  candidateVersion: '20270101023000',
  expectedVersions: '20270101023000'
});

export function compileProbe(prior) {
  assert.equal(digest(prior), '84868a486fc9ab39a68a8fc075e5a8ebe03d174e4916d0f37f444798f10fe481');
  const template = readFileSync(new URL('./s42a-catalog-probe.sql', import.meta.url), 'utf8');
  assert.equal(digest(template), '930a522cbff7f048eb748531045a7e2c8a3588f98f0f82eec226d016d52abc2a');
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
