import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';

const [kind, ...options] = process.argv.slice(2);
if (!['unit', 'integration'].includes(kind)) {
  throw new Error('Choose unit or integration tests; live Slack uses scripts/slack-smoke.mjs.');
}
if (options.length > 0) throw new Error(`Unexpected ${kind} test options: ${options.join(' ')}`);

const files = globSync(`tests/${kind}/**/*.test.ts`).sort();
if (files.length === 0) throw new Error(`No ${kind} tests found.`);

const result = spawnSync(
  process.execPath,
  ['--test', ...(kind === 'integration' ? ['--test-concurrency=1'] : []), ...files],
  { stdio: 'inherit' },
);
process.exitCode = result.status ?? 1;
