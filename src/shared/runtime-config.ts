export interface RuntimeConfig {
  signingSecret: string;
  clientId: string;
  clientSecret: string;
  appId: string;
  tokenEncryptionKeysJson: string;
  port: number;
  slackApiUrl: string | undefined;
  slackOAuthRedirectUri: string | undefined;
  f3NationBaseUrl: string | undefined;
  f3NationAppKey: string | undefined;
}

export function readRuntimeConfig(
  environment: Readonly<Record<string, string | undefined>>,
): RuntimeConfig {
  const signingSecret = environment.SLACK_SIGNING_SECRET;
  const clientId = environment.SLACK_CLIENT_ID;
  const clientSecret = environment.SLACK_CLIENT_SECRET;
  const appId = environment.SLACK_APP_ID;
  const tokenEncryptionKeysJson = environment.TOKEN_ENCRYPTION_KEYS_JSON;
  if (!signingSecret || !clientId || !clientSecret || !appId || !tokenEncryptionKeysJson) {
    throw new Error(
      'Set Slack OAuth credentials, SLACK_APP_ID, and TOKEN_ENCRYPTION_KEYS_JSON before starting the app.',
    );
  }

  const deployment = environment.DEPLOYMENT_ENVIRONMENT;
  if (deployment !== undefined && deployment !== '') {
    if (deployment !== 'staging' && deployment !== 'production')
      throw new Error('DEPLOYMENT_ENVIRONMENT_INVALID');
    const expected =
      deployment === 'staging' ? 'https://staging.api.f3nation.com' : 'https://api.f3nation.com';
    if (environment.F3_NATION_BASE_URL !== expected)
      throw new Error('DEPLOYMENT_F3_ENVIRONMENT_MISMATCH');
    if (!environment.F3_NATION_APP_KEY?.trim()) throw new Error('DEPLOYMENT_F3_KEY_REQUIRED');
  }

  const port = Number(environment.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('PORT must be an integer from 1 to 65535.');
  }

  const slackOAuthRedirectUri = environment.SLACK_OAUTH_REDIRECT_URI?.trim() || undefined;
  if (slackOAuthRedirectUri) {
    const url = URL.parse(slackOAuthRedirectUri);
    if (
      url?.protocol !== 'https:' ||
      url.pathname !== '/slack/oauth_redirect' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('SLACK_OAUTH_REDIRECT_URI must be an HTTPS /slack/oauth_redirect URL.');
  }

  return {
    signingSecret,
    clientId,
    clientSecret,
    appId,
    tokenEncryptionKeysJson,
    port,
    slackApiUrl: environment.SLACK_API_URL,
    slackOAuthRedirectUri,
    f3NationBaseUrl: environment.F3_NATION_BASE_URL,
    f3NationAppKey: environment.F3_NATION_APP_KEY,
  };
}
