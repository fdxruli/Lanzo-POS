import { build } from 'vite';

export async function buildApplicationPair({
  output,
  baselineRoot,
  candidateRoot,
  baselineCommit,
  candidateCommit,
  configureBuild,
}) {
  if (typeof configureBuild !== 'function') throw new TypeError('configureBuild is required');
  const builds = {};
  const priorCommit = process.env.VERCEL_GIT_COMMIT_SHA;
  const priorDirectory = process.cwd();
  try {
    for (const [label, root, commit] of [
      ['A', baselineRoot, baselineCommit],
      ['B', candidateRoot, candidateCommit],
    ]) {
      process.env.VERCEL_GIT_COMMIT_SHA = commit;
      process.chdir(root);
      const options = await configureBuild({ label, root, commit, output });
      await build(options);
      builds[label] = { root, commit, output: options.build?.outDir };
    }
  } finally {
    process.chdir(priorDirectory);
    if (priorCommit === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
    else process.env.VERCEL_GIT_COMMIT_SHA = priorCommit;
  }
  return builds;
}
