/*
 * A node provider proxy for the test of the worker in workerd
 * (tests/e2e/registry/proxy-request-id.test.ts): it writes one line for each
 * request it is sent, naming the network of its path and the X-Request-Id it
 * came with, and answers every one 503, as the real proxy does when no
 * provider answers.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const network = new URL(request.url).pathname.split('/')[1];
    console.log(`proxied ${network} ${request.headers.get('X-Request-Id')}`);
    return new Response('upstream error', { status: 503 });
  },
};
