import * as jsonRpc from '../../json-rpc.js';

import type * as Json         from '../../json-types.js';
import type * as KnownNetwork from '../../well-known/networks/network.js';

/*
 * The reads of a batch, packed into Multicall3's aggregate3
 * (github.com/mds1/multicall3). A provider bills each call of a batch, so
 * the reads of one block go to the node as one call, of up to
 * READS_PER_CALL reads, rather than as a call each.
 *
 * Every read is asked with allowFailure, so aggregate3 answers each one: with
 * its result, or with the data it reverted with, which is answered as the
 * revert a node answers a call with. A node that fails the aggregate3 call
 * fails each of its reads as it failed the call. A revert of aggregate3
 * itself says nothing about any read, so it fails them as a call the node did
 * not serve, as does an answer that is not aggregate3's result.
 *
 * A read made through Multicall3 has Multicall3 as its caller, where a call
 * of its own has none. None of the reads this API makes depends on its
 * caller: price feeds, which could, are read through their Comet, which
 * calls them either way.
 *
 * The reads of one call run in one transaction, so a read sees what the
 * reads before it changed. Of the reads this API makes, only
 * CometRewards.getRewardOwed changes anything: it accrues its Comet, which
 * moves the indices totalsBasic answers and getUtilization is computed from.
 * The API reads only the totals of totalsBasic, which accruing leaves as they
 * are, and no request that reads what an account is owed reads the
 * utilization.
 */

// Multicall3, at the same address on every network it is deployed to
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

// aggregate3((address target, bool allowFailure, bytes callData)[])
const AGGREGATE3 = '0x82ad56cb';

// the most reads one aggregate3 call carries: a hundred view reads spend a few million gas, far below what a provider lets a call spend
const READS_PER_CALL = 100;

/*
 * The block Multicall3 was deployed at on each network, as viem's chain
 * definitions give it. A read of an earlier block, or on a network not
 * named here, goes as a call of its own.
 */
const DEPLOYED_AT: { readonly [network in KnownNetwork.Name]?: number } = {
  'ethereum-mainnet': 14_353_601,
  'polygon-mainnet':  25_770_160,
  'arbitrum-mainnet':  7_654_707,
  'optimism-mainnet':  4_286_263,
  'base-mainnet':          5_022,
  'scroll-mainnet':           14,
  'mantle-mainnet':      304_717,
  'linea-mainnet':            42,
  'unichain-mainnet':          0,
  'ronin-mainnet':    26_023_535,
};

const ADDRESS  = /^0x[0-9a-fA-F]{40}$/;
const BYTES    = /^0x(?:[0-9a-fA-F]{2})*$/;
const QUANTITY = /^0x[0-9a-fA-F]+$/;

type Read = { to: string, data: string };

type Answer = { result: string } | { error: jsonRpc.Error };

/*
 * The calls to send in place of `asked`, and how to answer `asked` from
 * their responses, in its order.
 */
type Packing = {
  calls:   jsonRpc.Call[],
  answers: (responses: jsonRpc.Response<Json.Value>[]) => jsonRpc.Response<Json.Value>[],
};

/*
 * The calls of a batch on `network`, with the reads of each block packed: an
 * eth_call of data to an address, at a block given by its number, from the
 * block Multicall3 was deployed at on. Every other call is sent as it was
 * asked, and so is a read with no other read of its block to share a call
 * with. Undefined when nothing is packed, so the batch is sent as asked.
 */
function pack(network: KnownNetwork.Name, asked: jsonRpc.Call[]): Packing | undefined {
  // a call that names its own id is answered under it, which an id of a packed call could repeat
  if (asked.some(call => call.id !== undefined)) {
    return undefined;
  }
  const byBlock = new Map<string, number[]>();
  asked.forEach((call, index) => {
    const block = blockOf(network, call);
    if (block === undefined) {
      return;
    }
    const reads = byBlock.get(block);
    if (reads === undefined) {
      byBlock.set(block, [ index ]);
    } else {
      reads.push(index);
    }
  });
  // the reads each packed call carries, by the read that is asked first
  const chunks = new Map<number, number[]>();
  for (const reads of byBlock.values()) {
    for (let start = 0; start < reads.length; start += READS_PER_CALL) {
      const chunk = reads.slice(start, start + READS_PER_CALL);
      if (chunk.length > 1) {
        chunks.set(chunk[0]!, chunk);
      }
    }
  }
  if (chunks.size === 0) {
    return undefined;
  }
  /*
   * Each asked call is answered by the call sent in its place: itself, or the
   * aggregate3 call that carries it, in the place of the read it carries first.
   */
  const calls:   jsonRpc.Call[] = [];
  const sentAs:  number[] = [];
  const carried = new Map<number, { chunk: number[], position: number }>();
  for (const chunk of chunks.values()) {
    chunk.forEach((index, position) => carried.set(index, { chunk, position }));
  }
  asked.forEach((call, index) => {
    const read = carried.get(index);
    if (read === undefined) {
      sentAs[index] = calls.push(call) - 1;
    } else if (read.position === 0) {
      sentAs[index] = calls.push(aggregate3(read.chunk.map(member => asked[member]!))) - 1;
    } else {
      sentAs[index] = sentAs[read.chunk[0]!]!;
    }
  });
  return {
    calls,
    answers(responses) {
      const unpacked = new Map<number, Answer[]>();
      return asked.map((_, index) => {
        const response = responses[sentAs[index]!]!;
        const read     = carried.get(index);
        if (read === undefined) {
          return { ...response, id: index };
        }
        if (!unpacked.has(sentAs[index]!)) {
          unpacked.set(sentAs[index]!, answersOf(response, read.chunk.length));
        }
        return { jsonrpc: '2.0', id: index, ...unpacked.get(sentAs[index]!)![read.position]! };
      });
    },
  };
}

// the block of a read that can be packed, as one form of its number; undefined for any other call
function blockOf(network: KnownNetwork.Name, { method, params }: jsonRpc.Call): string | undefined {
  if (method !== 'eth_call' || params.length !== 2) {
    return undefined;
  }
  const [ transaction, block ] = params as [ unknown, unknown ];
  if (typeof(transaction) !== 'object' || transaction === null || Object.keys(transaction).length !== 2) {
    return undefined;
  }
  const { to, data } = transaction as Partial<Read>;
  if (typeof(to) !== 'string' || !ADDRESS.test(to) || typeof(data) !== 'string' || !BYTES.test(data)) {
    return undefined;
  }
  const deployedAt = DEPLOYED_AT[network];
  if (deployedAt === undefined || typeof(block) !== 'string' || !QUANTITY.test(block) || Number.parseInt(block, 16) < deployedAt) {
    return undefined;
  }
  return `0x${Number.parseInt(block, 16).toString(16)}`;
}

// one aggregate3 call of reads that share a block
function aggregate3(reads: jsonRpc.Call[]): jsonRpc.Call {
  const [ , block ] = reads[0]!.params as [ Read, string ];
  return {
    method: 'eth_call',
    params: [ { to: MULTICALL3, data: encodeAggregate3(reads.map(({ params }) => params[0] as Read)) }, block ],
  };
}

// what an aggregate3 call of `count` reads answers for each of them
function answersOf(response: jsonRpc.Response<Json.Value>, count: number): Answer[] {
  if (response.error !== undefined) {
    const error = jsonRpc.isExecutionReverted(response.error)
      ? { code: -32000, message: `aggregate3 reverted: ${response.error.message}` }
      : response.error;
    return Array.from({ length: count }, () => ({ error }));
  }
  const results = decodeAggregate3(response.result, count);
  if (results === undefined) {
    const error = { code: -32603, message: `aggregate3 answered with what is not the result of ${count} reads` };
    return Array.from({ length: count }, () => ({ error }));
  }
  return results.map(({ success, returnData }) => success ? { result: returnData } : { error: revertOf(returnData) });
}

/*
 * A read that reverted, as a node answers it: the reason, where the data is
 * an Error(string), follows "execution reverted", and the data is kept.
 */
function revertOf(data: string): jsonRpc.Error {
  const reason = reasonOf(data);
  return { code: 3, message: reason === undefined ? 'execution reverted' : `execution reverted: ${reason}`, data };
}

// the reason of an Error(string), whatever the case of the hex it came in
function reasonOf(data: string): string | undefined {
  if (data.slice(0, 10).toLowerCase() !== '0x08c379a0') {
    return undefined;
  }
  const { uint, bytes } = reader(`0x${data.slice(10)}`);
  const offset = uint(0);
  const length = offset === undefined ? undefined : uint(offset);
  const text   = offset === undefined || length === undefined ? undefined : bytes(offset + 32, length);
  return text === undefined ? undefined : new TextDecoder().decode(hexBytes(text));
}

function encodeAggregate3(reads: Read[]): string {
  const elements = reads.map(({ to, data }) => {
    const bytes = data.slice(2).toLowerCase();
    return to.slice(2).toLowerCase().padStart(64, '0')
      + word(1)                    // allowFailure
      + word(3 * 32)               // where callData begins: after the three words of the head
      + word(bytes.length / 2)
      + bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
  });
  let offset = 32 * elements.length;
  const offsets = elements.map(element => {
    const at = offset;
    offset += element.length / 2;
    return word(at);
  });
  return `${AGGREGATE3}${word(32)}${word(elements.length)}${offsets.join('')}${elements.join('')}`;
}

/*
 * What aggregate3 answered for `count` reads, or undefined for anything else.
 * The result is read only as Solidity lays it out: the array right after its
 * offset, the offsets of its elements after its length, each element where
 * the one before it ends, its data right after its head and padded with zeros
 * to whole words, and nothing after the last. Any other layout, which only a
 * node that is wrong or did not run aggregate3 answers, is no result, so the
 * reads fail as not served rather than with values read out of it.
 */
function decodeAggregate3(result: Json.Value | undefined, count: number): Array<{ success: boolean, returnData: string }> | undefined {
  if (typeof(result) !== 'string' || !BYTES.test(result)) {
    return undefined;
  }
  const { size, uint, bytes } = reader(result);
  if (uint(0) !== 32 || uint(32) !== count) {
    return undefined;
  }
  const answers: Array<{ success: boolean, returnData: string }> = [];
  // where the next element begins; the offsets count from the end of the array's length, at byte 64
  let at = 64 + 32 * count;
  for (let index = 0; index < count; index++) {
    const success = uint(at);
    const length  = uint(at + 64);
    if (uint(64 + 32 * index) !== at - 64 || (success !== 0 && success !== 1) || uint(at + 32) !== 64 || length === undefined) {
      return undefined;
    }
    const padded     = Math.ceil(length / 32) * 32;
    const returnData = bytes(at + 96, length);
    const padding    = bytes(at + 96 + length, padded - length);
    if (returnData === undefined || padding === undefined || !/^0x(?:00)*$/.test(padding)) {
      return undefined;
    }
    answers.push({ success: success === 1, returnData });
    at += 96 + padded;
  }
  return at === size ? answers : undefined;
}

/*
 * The words of ABI-encoded `hex`, read at byte offsets. A word is a number
 * only where it is no larger than the data, as every offset and length is;
 * past the end of the data there is none.
 */
function reader(hex: string) {
  const body = hex.slice(2);
  const size = body.length / 2;
  return {
    size,
    uint(at: number): number | undefined {
      if (!Number.isSafeInteger(at) || at < 0 || at + 32 > size || !/^0{48}$/.test(body.slice(at * 2, at * 2 + 48))) {
        return undefined;
      }
      const value = Number.parseInt(body.slice(at * 2 + 48, at * 2 + 64), 16);
      return value <= size ? value : undefined;
    },
    bytes(at: number, length: number): string | undefined {
      return at + length <= size ? `0x${body.slice(at * 2, (at + length) * 2)}` : undefined;
    },
  };
}

function word(value: number): string {
  return value.toString(16).padStart(64, '0');
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.slice(2).match(/../g) ?? [], pair => Number.parseInt(pair, 16));
}

export { DEPLOYED_AT, MULTICALL3, READS_PER_CALL, decodeAggregate3, encodeAggregate3, pack, revertOf };
