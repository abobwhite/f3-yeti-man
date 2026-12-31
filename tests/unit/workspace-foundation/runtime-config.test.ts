import assert from 'node:assert/strict';
import test from 'node:test';
import { readRuntimeConfig } from '../../../src/shared/runtime-config.ts';
import { localizeSlackCommand, slackCommand } from '../../../src/shared/slack-command.ts';

const credentials = {
  SLACK_SIGNING_SECRET: 'test-signing-secret',
  SLACK_CLIENT_ID: '123.456',
  SLACK_CLIENT_SECRET: 'client-secret',
  SLACK_APP_ID: 'AAPP1',
  TOKEN_ENCRYPTION_KEYS_JSON: '{"current":"v1","keys":{"v1":"test"}}',
};

test('runtime config supplies the local HTTP port and keeps secrets out of errors', () => {
  assert.deepEqual(readRuntimeConfig(credentials), {
    signingSecret: 'test-signing-secret',
    clientId: '123.456',
    clientSecret: 'client-secret',
    appId: 'AAPP1',
    tokenEncryptionKeysJson: credentials.TOKEN_ENCRYPTION_KEYS_JSON,
    port: 3000,
    slackApiUrl: undefined,
    slackOAuthRedirectUri: undefined,
    f3NationBaseUrl: undefined,
    f3NationAppKey: undefined,
  });
  assert.equal(readRuntimeConfig({ ...credentials, PORT: '4321' }).port, 4321);
  assert.equal(
    readRuntimeConfig({ ...credentials, SLACK_API_URL: 'http://127.0.0.1/api/' }).slackApiUrl,
    'http://127.0.0.1/api/',
  );
});

test('F3 URL and key are read directly from the injected environment', () => {
  for (const F3_NATION_BASE_URL of [
    'https://staging.api.f3nation.com',
    'https://api.f3nation.com',
  ]) {
    const configured = readRuntimeConfig({
      ...credentials,
      F3_NATION_BASE_URL,
      F3_NATION_APP_KEY: 'synthetic-environment-key',
    });
    assert.equal(configured.f3NationBaseUrl, F3_NATION_BASE_URL);
    assert.equal(configured.f3NationAppKey, 'synthetic-environment-key');
  }
});

test('runtime config rejects missing credentials and invalid ports', () => {
  for (const key of Object.keys(credentials)) {
    const environment = { ...credentials } as Record<string, string>;
    delete environment[key];
    assert.throws(() => readRuntimeConfig(environment), /Slack OAuth credentials/);
  }
  for (const PORT of ['0', '-1', '65536', 'not-a-port', '3.5']) {
    assert.throws(() => readRuntimeConfig({ ...credentials, PORT }), /PORT must be an integer/);
  }
});

test('hosted staging and production fail before startup when F3 Nation App environments are crossed', () => {
  for (const [DEPLOYMENT_ENVIRONMENT, F3_NATION_BASE_URL] of [
    ['staging', 'https://staging.api.f3nation.com'],
    ['production', 'https://api.f3nation.com'],
  ]) {
    const valid = {
      ...credentials,
      DEPLOYMENT_ENVIRONMENT,
      F3_NATION_BASE_URL,
      F3_NATION_APP_KEY: 'synthetic-key',
    };
    assert.equal(readRuntimeConfig(valid).f3NationBaseUrl, F3_NATION_BASE_URL);
    for (const wrong of [
      undefined,
      'https://other.example.com',
      DEPLOYMENT_ENVIRONMENT === 'staging'
        ? 'https://api.f3nation.com'
        : 'https://staging.api.f3nation.com',
    ]) {
      assert.throws(
        () => readRuntimeConfig({ ...valid, F3_NATION_BASE_URL: wrong }),
        /DEPLOYMENT_F3_ENVIRONMENT_MISMATCH/,
      );
    }
    assert.throws(
      () => readRuntimeConfig({ ...valid, F3_NATION_APP_KEY: '' }),
      /DEPLOYMENT_F3_KEY_REQUIRED/,
    );
  }
  assert.throws(
    () => readRuntimeConfig({ ...credentials, DEPLOYMENT_ENVIRONMENT: 'test' }),
    /DEPLOYMENT_ENVIRONMENT_INVALID/,
  );
});

test('runtime config supports an explicit HTTPS Slack OAuth callback', () => {
  const callback = 'https://sandbox.example.com/slack/oauth_redirect';
  assert.equal(
    readRuntimeConfig({ ...credentials, SLACK_OAUTH_REDIRECT_URI: callback }).slackOAuthRedirectUri,
    callback,
  );
  for (const url of [
    'http://localhost/slack/oauth_redirect',
    `${callback}#fragment`,
    'https://sandbox.example.com/slack/install',
    'invalid',
  ]) {
    assert.throws(
      () => readRuntimeConfig({ ...credentials, SLACK_OAUTH_REDIRECT_URI: url }),
      /SLACK_OAUTH_REDIRECT_URI/,
    );
  }
});

test('the local Slack command and help stay separate from hosted registration', () => {
  assert.equal(slackCommand({}), '/yeti');
  assert.equal(slackCommand({ SLACK_COMMAND: '/yeti-dev' }), '/yeti-dev');
  assert.equal(
    localizeSlackCommand('Open /yeti or /yeti-dev for local results.', '/yeti-dev'),
    'Open /yeti-dev or /yeti-dev for local results.',
  );
  assert.throws(() => slackCommand({ SLACK_COMMAND: '/wrong' }), /SLACK_COMMAND/);
  assert.throws(
    () => slackCommand({ SLACK_COMMAND: '/yeti-dev', DEPLOYMENT_ENVIRONMENT: 'staging' }),
    /local development only/,
  );
});
