import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { readRuntimeConfig } from '../src/shared/runtime-config.ts';
import { devOptions } from './dev-options.mjs';

const options = process.argv.slice(2);
devOptions(['docker', ...options]);
const profile = resolve(
  process.env.YETI_SLACK_DEV_PROFILE ?? join(homedir(), '.config/f3-yeti-man/slack-local.env'),
);
const mode = statSync(profile).mode;
if (mode & 0o077) throw new Error('Make the local Slack profile private with chmod 600.');
const settings = parseEnv(readFileSync(profile, 'utf8'));
if (
  settings.F3_NATION_BASE_URL !== 'https://staging.api.f3nation.com' ||
  !settings.F3_NATION_APP_KEY
)
  throw new Error('Set the staging F3 Nation App URL and discovery key in the local profile.');
const publicUrl = URL.parse(settings.YETI_NGROK_URL ?? '');
if (!publicUrl || publicUrl.origin !== settings.YETI_NGROK_URL || publicUrl.protocol !== 'https:')
  throw new Error('Set YETI_NGROK_URL to the stable HTTPS ngrok origin.');
const env = {
  ...process.env,
  ...settings,
  NODE_ENV: 'development',
  DEPLOYMENT_ENVIRONMENT: '',
  SLACK_COMMAND: '/yeti-dev',
  SLACK_API_URL: 'https://slack.com/api/',
  SLACK_OAUTH_REDIRECT_URI: new URL('/slack/oauth_redirect', publicUrl).href,
  COMPOSE_PROJECT_NAME: 'yeti-local',
  YETI_MONGO_PORT: '27018',
  MONGODB_DATABASE: 'f3_yeti_local',
};
const { port } = readRuntimeConfig(env);
const localUrl = `http://127.0.0.1:${port}`;
if (await fetch(`${localUrl}/health/live`, { signal: AbortSignal.timeout(1500) }).catch(() => null))
  throw new Error(
    `An app is already responding on port ${port}. Stop it before starting Yeti Man Local.`,
  );

async function tunnelStatus() {
  const response = await fetch('http://127.0.0.1:4040/api/tunnels', {
    signal: AbortSignal.timeout(1200),
  }).catch(() => undefined);
  if (!response) return 'absent';
  if (!response.ok) throw new Error('The local ngrok inspector could not be read.');
  const { tunnels } = await response.json();
  const tunnel = tunnels.find((item) => item.public_url === publicUrl.origin);
  if (!tunnel) return 'different';
  const address = URL.parse(tunnel.config.addr);
  if (
    !address ||
    !['localhost', '127.0.0.1'].includes(address.hostname) ||
    address.port !== String(port)
  )
    throw new Error('The stable ngrok URL is already forwarding to a different local server.');
  return 'ready';
}

let ngrok;
let app;
function stop() {
  app?.kill('SIGTERM');
  ngrok?.kill('SIGTERM');
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  let tunnel = await tunnelStatus();
  if (tunnel === 'different')
    throw new Error('Another ngrok agent is active. Start the configured stable tunnel first.');
  if (tunnel === 'absent') {
    ngrok = spawn('ngrok', ['http', localUrl, '--url', publicUrl.origin], { stdio: 'ignore' });
    ngrok.on('error', () => {});
    for (let i = 0; i < 20 && tunnel !== 'ready' && ngrok.exitCode === null; i++) {
      await delay(500);
      tunnel = await tunnelStatus();
    }
    if (tunnel !== 'ready') throw new Error('Could not start the stable tunnel. Check ngrok auth.');
  }
  console.log(`Yeti Man Local · /yeti-dev · ${publicUrl.origin}/slack/install`);
  app = spawn(process.execPath, ['scripts/dev-database.mjs', 'docker', ...options], {
    env,
    stdio: 'inherit',
  });
  const [code] = await once(app, 'exit');
  process.exitCode = code ?? 0;
} finally {
  ngrok?.kill('SIGTERM');
}
