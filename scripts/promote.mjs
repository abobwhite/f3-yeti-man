import { readFile } from 'node:fs/promises';
import { promoteCheckedImage } from './promotion.mjs';

// This entry point performs real deployment only from the explicitly enabled trusted-main workflow.
const {
  CHECKED_SHA: revision,
  GITHUB_REPOSITORY: repository,
  GH_TOKEN: githubToken,
  DIGITALOCEAN_TOKEN: token,
  DIGITALOCEAN_APP_ID: appId,
  APP_BASE_URL: base,
} = process.env;
if (
  !/^[a-f0-9]{40}$/.test(revision ?? '') ||
  !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '') ||
  !token ||
  !githubToken ||
  !/^[a-f0-9-]{36}$/.test(appId ?? '')
)
  throw Error('DEPLOYMENT_CONFIGURATION_REQUIRED');
const healthUrl = new URL('/health/ready', base);
if (healthUrl.protocol !== 'https:' || healthUrl.username || healthUrl.password)
  throw Error('HTTPS_REQUIRED');
const image = (await readFile(process.argv[2], 'utf8')).trim();
async function request(url, bearer, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error(`DEPLOYMENT_API_HTTP_${response.status}`);
  return response.json();
}
const doUrl = `https://api.digitalocean.com/v2/apps/${appId}`;
const result = await promoteCheckedImage({
  image,
  revision,
  provider: {
    async get() {
      return (await request(doUrl, token)).app;
    },
    async update(spec) {
      return (await request(doUrl, token, { method: 'PUT', body: JSON.stringify({ spec }) })).app;
    },
    async status(id) {
      return (await request(`${doUrl}/deployments/${id}`, token)).deployment;
    },
  },
  async currentMain() {
    return (await request(`https://api.github.com/repos/${repository}/commits/main`, githubToken))
      .sha;
  },
  async readHealth() {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Error('READINESS_FAILED_REVIEW_ROLLBACK');
    return response.json();
  },
});
// Safe release receipt for operator recovery; never print the fetched app spec or credentials.
console.log(JSON.stringify(result));
