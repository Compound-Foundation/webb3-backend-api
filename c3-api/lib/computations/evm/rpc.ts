import * as Eth      from '../../eth-constants.js';
import * as jsonRpc  from '../../json-rpc.js';
import * as Fallible from '../../fallible/fallible.js';
import { keccak256 } from '../../hash.js';

import * as Key     from '../../symbolic/key.js';
import * as Compute from '../../symbolic/computation.js';

import * as KnownNetwork from '../../well-known/networks/network.js';

import type * as Json from '../../json-types.js';

type EvmRpc = Compute.Batch.Spec<{
  name: 'evmRpc',
  /*
   * `maxBytes`, when given, is the most of each call's answer read: a longer
   * answer fails as BodyTooLarge, or, with an error status, as not served
   * (json-rpc.ts, expectJsonBody). Each call is then
   * asked in a request of its own, so that no answer takes another's share,
   * however the evaluator batched the calls.
   *
   * `singleProvider`, when given, asks the node provider proxy to answer
   * every call from the network's top-ranked provider (X-Single-Provider),
   * even while another stands in as its fallback: a call that provider
   * fails is answered with its error, not asked of another provider, whose
   * chain can differ from the first's near the head.
   */
  frame: { apiHost:string , nodeHost:string, nodeKey:string, network: KnownNetwork.Name, maxBytes?: number, singleProvider?: true },
  item:  jsonRpc.Call,
  returns: jsonRpc.Response<Json.Value>[],
}>;

const evmRpc = Compute.Batch.Functor<EvmRpc>({}).implement({
  version: 1,
  async key(name, { items, ...context }) {
    return Key.toKey(name, {
      itemHash: keccak256(JSON.stringify(items)),
      ...context,
    });
  },
  async compute({ frame, items }) {
    const post = (calls: jsonRpc.Call[]) => jsonRpc.postBatch({
      calls,
      endpoint: Eth.nodeEndpoint(frame.nodeHost, frame.nodeKey, frame.network),
      headers:  { origin: frame.apiHost, ...(frame.singleProvider === true ? { 'x-single-provider': 'true' } : {}) },
      maxBytes: frame.maxBytes,
    });
    if (frame.maxBytes === undefined) {
      return post(items);
    }
    /*
     * The requests go out at once. Once all have settled, the answers are
     * returned in the order of their calls, or else the failure of the first
     * call, in that order, whose request failed: as when the calls are asked
     * one after another. A call answered with an error is an answer here,
     * which its reader fails.
     */
    const answers = await Promise.allSettled(items.map(call => post([ call ])));
    const responses: jsonRpc.Response<Json.Value>[] = [];
    for (const answer of answers) {
      if (answer.status === 'rejected') {
        throw answer.reason;
      }
      if (Fallible.isFailure(answer.value)) {
        return answer.value;
      }
      responses.push(...Fallible.must(answer.value));
    }
    return responses;
  },
});

/*
 * A call the node answered with an error that is not a revert: a rate limit,
 * a block it does not have, its own failure, or the proxy's mask over any of
 * them. The contract said nothing, so the node did not serve the call, as when
 * it fails the whole request.
 */
function notServed(method: string, error: jsonRpc.Error): jsonRpc.NotServed {
  return new jsonRpc.NotServed(`${method}: call error: ${jsonRpc.formatError(error)}`, { cause: error });
}

export { EvmRpc, evmRpc, notServed };
