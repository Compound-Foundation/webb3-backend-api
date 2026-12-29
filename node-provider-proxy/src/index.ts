import * as Sentry       from '@sentry/cloudflare';
import { Settings      } from './settings.js';
import { handleRequest, pathSegmentsOf } from './handler.js';
import * as providers    from './providers.js'
import { sentryOptions, secretsOf, makeRedactor } from './sentry.js';

export interface Env extends providers.Secrets {
  // kv for storing provider and application metadata
  kv: KVNamespace;
  // behavioral settings, such as fallback expiration TTL
  settings: Settings;
  // configurable allow key and allow list
  allowedAppKey: string;
  allowedHosts: string[];
  // error and trace reporting; Sentry stays disabled when SENTRY_DSN is unset
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
}

// Stub execution context for the default fetch() arg (and tests). Only
// waitUntil/passThroughOnException are used; cast past the other
// ExecutionContext members (props/tracing) added in newer workers-types.
const noopContext = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

/*
 * security headers applied to every response, per security team recommendation
 */
const SECURITY_HEADERS: Record<string, string> = {
  'Strict-Transport-Security':    'max-age=63072000; includeSubDomains; preload',
  'Content-Security-Policy':      "default-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options':       'nosniff',
  'X-Frame-Options':              'DENY',
  'Referrer-Policy':              'no-referrer',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

const handler = {
  async fetch(
    request: Request,
    env: Env,
    context: ExecutionContext = noopContext,
  ): Promise<Response> {
    // Answer OPTIONS requests with CORS headers.
    const origin = request.headers.get('origin') ?? '<unknown>';
    if (request.method === 'OPTIONS') { // 200: OK
      return cors(origin, new Response());
    }
    /*
     * Workers Logs keeps console output, so log text is redacted as Sentry
     * events are. The path's app key is redacted at any length: without
     * allowedAppKey it is whatever the caller sent. 'default' is no secret.
     */
    const pathKey = pathSegmentsOf(request)[1];
    const { redactText } = makeRedactor(secretsOf(env), pathKey === 'default' ? [] : [ pathKey ]);
    // Validate the request, then forward it to the node provider.
    let response; try {
      /*
       * Load secrets from environment to instantiate node endpoints. A
       * missing secret fails every request, and is answered and logged as
       * any other unexpected error rather than escaping the handler.
       */
      const endpoints = providers.instantiate(env);
      response = await handleRequest(request, {
        endpoints,
        kv:       env.kv,
        settings: env.settings,
        allowedAppKey: env.allowedAppKey,
        allowedHosts: env.allowedHosts,
        // waitUntil is a method: the runtime refuses a call made off the context
        defer:    promise => context.waitUntil(promise),
        redact:   redactText,
      });
    } catch (error) {
      const text = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
      console.error(`unexpected error: ${redactText(text)}`);
      // The 500 below is unexpected, so report it as unhandled.
      Sentry.captureException(error, { mechanism: { handled: false, type: 'node-provider-proxy.fetch' } });
      return cors(origin, new Response(`unexpected error`, { status: 500 }));
    }
    // Always respond with proper CORS headers.
    response.headers.set('Content-Type', 'application/json');
    return cors(origin, response);
  },
};

export default Sentry.withSentry(sentryOptions, handler);

function cors(origin: string, response: Response) {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Headers', 'Content-Type, User-Agent, Accept');
  headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  for (const [ name, value ] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  const status = response.status;
  return new Response(response.body, { ...response, headers, status });
}
