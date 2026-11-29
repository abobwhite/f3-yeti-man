import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SmokeFailure, smokeConfig, smokeEvidence, smokeExitCode } from './slack-smoke-support.mjs';

if (process.argv.slice(2).join(' ') === '--help') {
  console.log(
    'Run npm run test:slack -- --workspace sandbox from an interactive terminal. Configure ignored .env.slack-smoke first; see docs/verification/manual-entry.md. The harness uses real Slack UI interactions and read-only API checks.',
  );
} else {
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const evidencePath = join(tmpdir(), `yeti-slack-smoke-${runId}.json`);
  try {
    smokeConfig(process.argv.slice(2), process.env);
    if (!process.stdin.isTTY) throw new SmokeFailure('SMOKE_INTERACTIVE_TERMINAL_REQUIRED');
    const result = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-isolation=none',
        '--test-concurrency=1',
        'tests/slack/manual-entry.test.ts',
      ],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          SLACK_SMOKE_RUN_ID: runId,
          SLACK_SMOKE_STARTED_AT: startedAt,
          SLACK_SMOKE_EVIDENCE_PATH: evidencePath,
        },
      },
    );
    if (!existsSync(evidencePath))
      writeFileSync(
        evidencePath,
        JSON.stringify(smokeEvidence({ runId, startedAt, results: {} }), null, 2),
        { mode: 0o600, flag: 'wx' },
      );
    process.exitCode = smokeExitCode(result.status, JSON.parse(readFileSync(evidencePath, 'utf8')));
  } catch (error) {
    if (!existsSync(evidencePath))
      writeFileSync(
        evidencePath,
        JSON.stringify(
          { ...smokeEvidence({ runId, startedAt, results: {} }), status: 'blocked' },
          null,
          2,
        ),
        { mode: 0o600, flag: 'wx' },
      );
    console.error(error instanceof SmokeFailure ? error.message : 'SMOKE_UNEXPECTED_FAILURE');
    process.exitCode = 2;
  }
  console.log(`Redacted evidence: ${evidencePath}`);
}
