import { rewriteFramesIntegration } from '@sentry/cloudflare';
import type { CloudflareOptions } from '@sentry/cloudflare';

/*
 * Secret redaction. The app key and node-provider API keys travel inside URL
 * paths, such as https://<proxy host>/<network>/<app key> and
 * https://<subdomain>.g.alchemy.com/v2/<key>, which the SDK's key-name
 * denylist does not cover. The beforeSend, beforeSendSpan and beforeBreadcrumb
 * hooks replace each occurrence of a secret value with "[Filtered]". They
 * build redacted copies, so objects the worker still holds (such as arguments
 * passed to console.*) are left unchanged.
 */
const FILTERED = '[Filtered]';

// Shorter values (empty strings, placeholders) would match ordinary text.
const MIN_SECRET_LENGTH = 8;

/*
 * Finds every occurrence of every secret in the original text, merges
 * overlapping spans, and replaces each merged span with one "[Filtered]".
 */
function redactString(text: string, secrets: string[]): string {
  const spans: Array<[number, number]> = [];
  for (const secret of secrets) {
    // Advance by one so overlapping occurrences ("aa" in "aaa") are all found.
    for (let start = text.indexOf(secret); start !== -1; start = text.indexOf(secret, start + 1)) {
      spans.push([ start, start + secret.length ]);
    }
  }
  if (spans.length === 0) {
    return text;
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let result = '';
  let position = 0;
  let [ spanStart, spanEnd ] = spans[0];
  for (const [ start, end ] of spans) {
    if (start < spanEnd) {
      spanEnd = Math.max(spanEnd, end);
      continue;
    }
    result += text.slice(position, spanStart) + FILTERED;
    position = spanEnd;
    [ spanStart, spanEnd ] = [ start, end ];
  }
  return result + text.slice(position, spanStart) + FILTERED + text.slice(spanEnd);
}

function redactValue(
  value: unknown,
  secrets: string[],
  copies: Map<object, unknown>,
): unknown {
  if (typeof value === 'string') {
    return redactString(value, secrets);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (copies.has(value)) {
    return copies.get(value);
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    copies.set(value, copy);
    for (const item of value) {
      copy.push(redactValue(item, secrets, copies));
    }
    return copy;
  }
  if (value instanceof Error) {
    // An error's name, message and stack are not enumerable.
    const copy: Record<string, unknown> = {
      name: value.name,
      message: redactString(value.message, secrets),
    };
    if (value.stack !== undefined) {
      copy.stack = redactString(value.stack, secrets);
    }
    copies.set(value, copy);
    return copy;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    // Class instances such as URL or Headers: keep their serialised form.
    const toJSON = (value as { toJSON?: () => unknown }).toJSON;
    return typeof toJSON === 'function'
      ? redactValue(toJSON.call(value), secrets, copies)
      : redactString(String(value), secrets);
  }
  const copy: Record<string, unknown> = {};
  copies.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    copy[key] = redactValue(item, secrets, copies);
  }
  return copy;
}

/*
 * secretValues (env bindings) are redacted from MIN_SECRET_LENGTH up;
 * requestSecrets (caller-supplied, such as a path app key) at any non-zero length.
 */
function makeRedactor(secretValues: unknown[], requestSecrets: unknown[] = []) {
  const isString = (value: unknown): value is string => typeof value === 'string';
  const secretList = [
    ...secretValues.filter(isString).filter(value => value.length >= MIN_SECRET_LENGTH),
    ...requestSecrets.filter(isString).filter(value => value.length > 0),
  ];
  const secrets = secretList.length === 0 ? null : [ ...new Set(secretList) ];
  const redact = <T>(payload: T): T =>
    secrets === null
      ? payload
      : redactValue(payload, secrets, new Map()) as T;
  /*
   * An event's sdkProcessingMetadata holds SDK objects (scopes, the request)
   * that the SDK reads after beforeSend and that are never sent as they are.
   * Only its dynamic sampling context, which becomes the envelope's trace
   * header, is redacted.
   */
  const redactEvent = <T extends { sdkProcessingMetadata?: Record<string, unknown> }>(
    event: T,
  ): T => {
    const { sdkProcessingMetadata, ...rest } = event;
    const redacted = redact(rest) as T;
    if (sdkProcessingMetadata !== undefined) {
      const { dynamicSamplingContext } = sdkProcessingMetadata;
      redacted.sdkProcessingMetadata = dynamicSamplingContext === undefined
        ? sdkProcessingMetadata
        : { ...sdkProcessingMetadata, dynamicSamplingContext: redact(dynamicSamplingContext) };
    }
    return redacted;
  };
  const redactText = (text: string): string =>
    secrets === null ? text : redactString(text, secrets);
  return { redact, redactEvent, redactText };
}

/*
 * Every string binding other than SENTRY_* is the app key or a provider
 * secret, so new providers are redacted without changes here.
 */
function secretsOf(env: object): unknown[] {
  return Object.entries(env)
    .filter(([name]) => !name.startsWith('SENTRY_'))
    .map(([, value]) => value);
}

/*
 * Wrangler bundles the worker into a single index.js. Its frames are renamed
 * to app:///index.js, the name scripts/deploy-with-sentry.sh
 * uploads the source map under, so Sentry can map them back to the TypeScript
 * source wherever the runtime reports the bundle from. Sentry looks the map up
 * by abs_path, so both fields are set.
 */
const BUNDLE_FILE = 'index.js';
const BUNDLE_PATH = `app:///${BUNDLE_FILE}`;

function rewriteBundleFrame<T extends { filename?: string; abs_path?: string }>(frame: T): T {
  if (frame.filename?.split('/').pop() === BUNDLE_FILE) {
    frame.filename = BUNDLE_PATH;
    frame.abs_path = BUNDLE_PATH;
  }
  return frame;
}

interface SentryEnv {
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
}

/*
 * Sentry options for the node-provider-proxy worker. Without SENTRY_DSN (as in
 * the test suite) the SDK stays disabled. The release is SENTRY_RELEASE, which
 * scripts/deploy-with-sentry.sh sets to the git commit, or else the
 * CF_VERSION_METADATA binding. Secrets are redacted as secretsOf names them.
 */
function sentryOptions(env: SentryEnv): CloudflareOptions {
  const environment = env.SENTRY_ENVIRONMENT ?? 'local';
  const { redact, redactEvent } = makeRedactor(secretsOf(env));
  return {
    dsn: env.SENTRY_DSN,
    environment,
    // Sample every trace locally; 10% of traces in deployed environments.
    tracesSampleRate: environment === 'local' ? 1.0 : 0.1,
    // beforeSendSpan only runs for streamed spans, so SENTRY_TRACE_LIFECYCLE
    // must not switch to static transactions.
    traceLifecycle: 'stream',
    // Never send trace headers to node providers: the baggage header carries
    // the DSN public key.
    tracePropagationTargets: [],
    dataCollection: {
      // Do not attach client IP addresses to events.
      userInfo: false,
      // RPC request and response bodies are large and add little to errors.
      httpBodies: [],
      cookies: false,
      // Clears query_string only; the query stays in the URL, where the
      // redaction hooks below filter secrets.
      urlQueryParams: false,
      // userInfo does not cover request headers, which the http.server span
      // records as attributes: cf-connecting-ip, x-forwarded-for, referer and
      // cookie among them. Keep only these.
      httpHeaders: {
        request: { allow: ['user-agent', 'content-type', 'origin'] },
        response: false,
      },
    },
    // The workers log whole RPC requests and upstream responses with console.*,
    // and the Console integration would attach them to every error as
    // breadcrumbs. Dropping it keeps those bodies out, as httpBodies does for
    // the SDK's own request data.
    integrations: (defaults) => [
      ...defaults.filter((integration) => integration.name !== 'Console'),
      rewriteFramesIntegration({ iteratee: rewriteBundleFrame }),
    ],
    beforeSend: (event) => redactEvent(event),
    beforeSendSpan: (span) => redact(span),
    beforeBreadcrumb: (breadcrumb) => redact(breadcrumb),
  };
}

export { sentryOptions, makeRedactor, secretsOf, rewriteBundleFrame };
