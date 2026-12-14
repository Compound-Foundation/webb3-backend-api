import { AsyncLocalStorage } from 'node:async_hooks';

/*
 * The id of the request, or of the Cron invocation, that the code running
 * now works for. The entrypoint makes one for each and runs everything that
 * answers it under withRequestId(), so a call to the node provider proxy
 * carries the id wherever it is made, deep in a computation or in the
 * registry's import, and the proxy's lines about the call name it.
 *
 * It is kept here, per request, because nothing else fits: the
 * request-counting fetch is one object that every request of an isolate
 * shares and resets, and a computation's inputs make up its cache key, which
 * an id would make unique to one request. Workers implements only part of
 * Node's AsyncLocalStorage, so nothing but run() and getStore() is used.
 */
const store = new AsyncLocalStorage<string>();

// the header an answer, and a call to the node provider proxy, carries the id in
const REQUEST_ID_HEADER = 'X-Request-Id';

function withRequestId<T>(requestId: string, work: () => T): T {
  return store.run(requestId, work);
}

/*
 * The headers a call to the node provider proxy adds for the request it is
 * made for: the id, or none outside a request. Only the two callers of the
 * proxy add them (lib/computations/evm/rpc.ts, src/registry/enrichment.ts):
 * no other service the worker calls gets the id.
 */
function requestIdHeader(): Record<string, string> {
  const requestId = store.getStore();
  return requestId === undefined ? {} : { [REQUEST_ID_HEADER]: requestId };
}

export { REQUEST_ID_HEADER, requestIdHeader, withRequestId };
