type Options = { baseUrl?: string; apiKey?: string; fetch?: typeof fetch };
const maximumBytes = 1_048_576;

/** Configured-origin, read-only transport. Upstream bodies/errors never become user messages. */
export function createF3NationClient(options: Options = {}) {
  let base: URL;
  try {
    base = new URL(options.baseUrl ?? 'https://staging.api.f3nation.com');
  } catch {
    throw new Error('F3_API_INVALID_BASE_URL');
  }
  if (
    base.protocol !== 'https:' ||
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash
  )
    throw new Error('F3_API_INVALID_BASE_URL');
  const origin = base.origin;
  const request = options.fetch ?? fetch;
  return {
    async get(
      path: string,
      query: Record<string, string> = {},
      authenticated = false,
    ): Promise<unknown> {
      const url = new URL(path, origin);
      if (url.origin !== origin || !url.pathname.startsWith('/v1/'))
        throw new Error('F3_API_INVALID_REQUEST');
      url.search = new URLSearchParams(query).toString();
      const headers: Record<string, string> = { Client: 'f3-yeti-man', Accept: 'application/json' };
      if (authenticated && options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
      try {
        const response = await request(url, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(2000),
        });
        if (response.status === 429) throw new Error('F3_API_RATE_LIMITED');
        if (!response.ok)
          throw Object.assign(new Error('F3_API_UNAVAILABLE'), { status: response.status });
        if (Number(response.headers.get('content-length')) > maximumBytes)
          throw new Error('F3_API_INVALID_RESPONSE');
        const reader = response.body?.getReader();
        if (!reader) throw new Error('F3_API_INVALID_RESPONSE');
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maximumBytes) throw new Error('F3_API_INVALID_RESPONSE');
            chunks.push(value);
          }
        } finally {
          await reader.cancel();
        }
        try {
          return JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          throw new Error('F3_API_INVALID_RESPONSE');
        }
      } catch (error) {
        if (
          error instanceof Error &&
          /^F3_API_(RATE_LIMITED|UNAVAILABLE|INVALID_RESPONSE)$/.test(error.message)
        )
          throw error;
        throw new Error('F3_API_UNAVAILABLE');
      }
    },
  };
}
export type F3NationClient = ReturnType<typeof createF3NationClient>;
