import * as Eth      from '../../eth-constants.js';
import * as jsonRpc  from '../../json-rpc.js';
import { keccak256 } from '../../hash.js';

import * as Key     from '../../symbolic/key.js';
import * as Debug   from '../../debug-log.js';
import * as Compute from '../../symbolic/computation.js';

import * as KnownNetwork from '../../well-known/networks/network.js';

import { EvmRpc, notServed } from './rpc.js';

type EthGetLogs = Compute.Spec<{
  name: 'ethGetLogs',
  depends: [ EvmRpc ],
  expects: {
    filter: Eth.Event.Filter,
    apiHost: string,
    nodeHost: string,
    nodeKey: string,
    network: KnownNetwork.Name,
    addresses: Eth.Address[],
    blockRange: [ Eth.BlockNumber, Eth.BlockNumber ],
    // the most bytes of the node's answer read: a longer one fails as logs too large (isLogsTooLarge)
    maxBytes?: number,
    // asked of the network's top-ranked provider alone, as a range near the head is (rpc.ts)
    singleProvider?: true,
  },
  returns: Eth.Event.Log[],
}>;

/*
 * implementations -- cached and uncached
 */
const { implement, pipe1 } = Compute.Functor<EthGetLogs>({});

/*
 * A range of logs the node refused for its size: the node provider proxy
 * answers a provider's refusal of a range whose logs do not fit one answer,
 * about 10,000 of them, or that spans more blocks than the provider reads at
 * once, as QuickNode refuses one of more than 10,000 while it stands in for
 * Alchemy, with its own error, RESPONSE_TOO_LARGE, when the range was asked
 * of that provider first (node-provider-proxy/src/handler.ts), and masks
 * every other error. The same blocks read in shorter ranges are answered,
 * and that is the reader's to do: the transaction history reads such a range
 * again in finer ones, each a range of its own. As any NotServed, a refusal
 * nobody reads again fails the request with 503. Any other error says
 * nothing of the range.
 */
class LogsTooLarge extends jsonRpc.NotServed {
  constructor(where: string, error: jsonRpc.Error) {
    super(`${where}: refused for its size: ${jsonRpc.formatError(error)}`, { cause: error });
    this.name = 'LogsTooLarge';
  }
}

// a range of logs refused for its size, by the node or by the reader's own limit on an answer (maxBytes)
function isLogsTooLarge(error: unknown): error is LogsTooLarge | jsonRpc.BodyTooLarge {
  return error instanceof LogsTooLarge || jsonRpc.isBodyTooLarge(error);
}

/*
 * NOTE(jordan): caching of ethGetLogs RPCs is not recommended in
 * production as we currently don't have a way to index ethGetLogs
 * effectively [1]. It produces huge numbers of cold cache entries, which
 * wastes storage and creates latency due to the cache writes.
 *
 * To index ethGetLogs effectively we probably need discretization [2].
 *
 * Overall, since log streams are not reused across most computations, at
 * least today, the benefit of not spamming the cache outweighs the cost
 * of retrieving the logs from a node endpoint as-needed.
 *
 */
const ethGetLogs = implement({
  version: 3,
  /*
   * eth_getLogs is keyed by hashing a formatted string of the filter
   * object, in order to keep keys within size limits while maintaining a
   * relatively-readable uniqueness.
   */
  async key(name: string, { filter, maxBytes, ...context }) {
    return Key.toKey(name, {
      /*
       * NOTE(jordan): Key.toKey(..) will sort and format the topics in
       * our filter for us, so that the hash is deterministic regardless
       * of the insertion order of the filter fields.
       */
      topics: `0x${keccak256(Key.toKey('', filter))}`,
      ...context,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
  },
  compute(
    {
      filter,
      addresses,
      apiHost,
      nodeHost,
      nodeKey,
      network,
      blockRange: [ start, end ],
      maxBytes,
      singleProvider,
    }: EthGetLogs['expects'],
    debug: Debug.Logger
  ): Compute.Returns<EthGetLogs> {
    const logsDebug = debug.scope(`eth_getLogs`);
    const debugPayload = {
      filter,
      network,
      addresses,
      blockRange: [ start, end ],
      blockDistance: end - start,
    };
    logsDebug.log(`eth_getLogs`, debugPayload);
    const call: jsonRpc.Call = {
      method: 'eth_getLogs',
      params: [{
        topics:    Eth.Event.encodeFilter(filter),
        address:   addresses,
        fromBlock: Eth.Hex.fromNumber(start),
        toBlock:   Eth.Hex.fromNumber(end),
      }],
    };
    return pipe1([
      { evmRpc: { frame: { apiHost, nodeHost, nodeKey, network, ...(maxBytes === undefined ? {} : { maxBytes }), ...(singleProvider === true ? { singleProvider } : {}) }, items: [ call ] } },
      ([{ result, error }]) => {
        if (error) {
          const where = `ethGetLogs(${addresses} on ${network} from ${start} to ${end})`;
          if (jsonRpc.isResponseTooLarge(error)) {
            logsDebug.warn(`${where} refused for its size`, { error });
            throw new LogsTooLarge(where, error);
          }
          logsDebug.error(`eth_getLogs`, { error }, debugPayload);
          throw notServed(where, error);
        }
        return result as EthGetLogs['returns'];
      },
    ]);
  },
});

export { EthGetLogs, LogsTooLarge, ethGetLogs, isLogsTooLarge };
