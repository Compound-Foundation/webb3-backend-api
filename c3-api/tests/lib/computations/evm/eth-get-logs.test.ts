import t from 'tap';

import * as Eth      from '../../../../lib/eth-constants.js';
import * as Debug    from '../../../../lib/debug-log.js';
import * as jsonRpc  from '../../../../lib/json-rpc.js';
import * as Flags    from '../../../../lib/flags.js';
import { BigNumber } from '../../../../lib/bignumber.js';
import { BigFixnum } from '../../../../lib/bigfixnum.js';

import * as Evaluator  from '../../../../lib/symbolic/evaluator.js';
import { MemoryCache } from '../../../../lib/symbolic/cache.js';

import * as evm from '../../../../lib/computations/evm.js';
import { isLogsTooLarge } from '../../../../lib/computations/evm/eth-get-logs.js';

import '../../../../shim/node-self.js';

/*
 * A node provider refuses an eth_getLogs whose logs do not fit one answer,
 * and the node provider proxy answers the refusal with its own error,
 * RESPONSE_TOO_LARGE. The node here refuses a range that holds more than
 * `cap` of the account's logs, one log for each entry of `blocks`, so a
 * block named twice holds two, with that error, or with `error` when one is
 * named. It records every range it is asked for.
 */
const flags = Flags.parseWithDefaults(process.env);
const debug = Debug.MakeLogger([]).configure(process.env);

const CONTRACT = '0x784efeb622244d2348d4f2522f8860b96fbece89';
const TOPIC    = '0xfa56f7b24f17183d81894d3ac2ee654e3c26388d17a28dbd9549b8114304e1f4';

type Node = {
  cap: number, blocks: number[], asked: Array<[ number, number ]>, error?: jsonRpc.Error,
  // the first blocks of the ranges whose request the node answers 20 ms late, and of those it answers with HTTP 503
  late?: number[], down?: number[],
};

function logAt(block: number, index: number) {
  return {
    address:          CONTRACT,
    topics:           [ TOPIC ],
    data:             '0x',
    blockNumber:      Eth.Hex.fromNumber(block),
    blockHash:        `0x${block.toString(16).padStart(64, '0')}`,
    transactionHash:  `0x${index.toString(16).padStart(8, '0')}${block.toString(16).padStart(56, '0')}`,
    transactionIndex: '0x0',
    logIndex:         Eth.Hex.fromNumber(index),
    removed:          false,
  };
}

const original = globalThis.fetch;
t.teardown(() => { globalThis.fetch = original; });

function serve(node: Node): void {
  globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.json() as { id: number, method: string, params: any[] } | Array<{ id: number, method: string, params: any[] }>;
    const calls = body instanceof Array ? body : [ body ];
    const firstBlocks = calls.map(({ params }) => parseInt(params[0].fromBlock, 16));
    if (firstBlocks.some(block => node.late?.includes(block))) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (firstBlocks.some(block => node.down?.includes(block))) {
      return new Response('no provider', { status: 503 });
    }
    const responses = calls.map(({ id, method, params }) => {
      if (method !== 'eth_getLogs') {
        throw new Error(`the node is not asked ${method}`);
      }
      const from = parseInt(params[0].fromBlock, 16);
      const to   = parseInt(params[0].toBlock, 16);
      node.asked.push([ from, to ]);
      const logs = node.blocks
        .map((block, index) => ({ block, index }))
        .filter(({ block }) => block >= from && block <= to)
        .map(({ block, index }) => logAt(block, index));
      return logs.length > node.cap
        ? { jsonrpc: '2.0', id, error: node.error ?? jsonRpc.RESPONSE_TOO_LARGE }
        : { jsonrpc: '2.0', id, result: logs };
    });
    return new Response(JSON.stringify(body instanceof Array ? responses : responses[0]));
  }) as typeof globalThis.fetch;
}

async function logsOf(node: Node, blockRange: [ number, number ], maxBytes?: number) {
  serve(node);
  const evaluator = Evaluator.instantiate<evm.EthGetLogs>(evm.applyIndexBias('default', evm) as any, {
    cache: new MemoryCache({}, [ BigFixnum.JsonReviver, BigNumber.JsonReviver ]),
    debug,
    flags,
  });
  return await evaluator.evaluate(evaluator.pull1({
    ethGetLogs: {
      apiHost:   'api.test',
      nodeHost:  'node.test',
      nodeKey:   'key',
      network:   'base-mainnet',
      addresses: [ CONTRACT ],
      filter:    [ [ TOPIC ] ],
      blockRange,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    },
  })) as Array<{ blockNumber: string, logIndex: string }>;
}

const blocksOf = (logs: Array<{ blockNumber: string }>) => logs.map(log => parseInt(log.blockNumber, 16));

t.test('a range whose logs fit one answer is read in one call', async t => {
  const node: Node = { cap: 10_000, blocks: [ 3, 500, 9_999 ], asked: [] };
  t.same(blocksOf(await logsOf(node, [ 0, 10_000_000 ])), [ 3, 500, 9_999 ]);
  t.same(node.asked, [ [ 0, 10_000_000 ] ], 'in one call');
});

/*
 * A range with more logs than one answer holds is the reader's to read again
 * in shorter ranges: the transaction history reads it as finer ranges, each
 * a range of its own. ethGetLogs asks once and says why the range was
 * refused.
 */
t.test('a range refused for its size fails after one call, as logs too large', async t => {
  const blocks = Array.from({ length: 100 }, (_, index) => index * 99_991 + 7);
  const node: Node = { cap: 8, blocks, asked: [] };
  const failure = await logsOf(node, [ 0, 9_999_999 ]).then(() => null, (error: unknown) => error);
  t.ok(isLogsTooLarge(failure), 'the failure is LogsTooLarge');
  t.ok(jsonRpc.isNotServed(failure), 'which is a request the node did not serve, a 503 where nobody reads it again');
  t.match((failure as Error).message, /from 0 to 9999999\): refused for its size/, 'naming the range');
  t.same(node.asked, [ [ 0, 9_999_999 ] ], 'after one call, not read in parts');
});

/*
 * Any other error says nothing of the range: the proxy's mask of a rate limit
 * or of a provider that failed the call, and a provider's own -32005, which
 * Infura answers a rate limit with too, when the proxy does not mask it.
 */
for (const error of [ { code: -32000, message: 'upstream error' }, { code: -32005, message: 'daily request count exceeded, request rate limited' } ]) {
  t.test(`a range the node fails with another error fails after one call, not as logs too large (${error.message})`, async t => {
    const node: Node = { cap: -1, blocks: [], asked: [], error };
    const failure = await logsOf(node, [ 0, 9_999_999 ]).then(() => null, (error: unknown) => error);
    t.ok(jsonRpc.isNotServed(failure) && !isLogsTooLarge(failure), 'the failure is NotServed, not LogsTooLarge');
    t.match((failure as Error).message, /call error/, 'as the node did not serve it');
    t.same(node.asked, [ [ 0, 9_999_999 ] ], 'after one call');
  });
}

/*
 * A reader may take less than the node answers at once: with `maxBytes`, an
 * answer longer than that is not read past it, and the range fails as logs
 * too large, as a refusal by the node does, so that the reader reads it in
 * shorter ranges. Within the limit, the logs are the answer.
 */
t.test('an answer longer than maxBytes fails as logs too large, and one within it is the logs', async t => {
  const blocks = Array.from({ length: 100 }, (_, index) => index * 99_991 + 7);
  const long = await logsOf({ cap: 10_000, blocks, asked: [] }, [ 0, 9_999_999 ], 4_096).then(() => null, (error: unknown) => error);
  t.ok(isLogsTooLarge(long) && jsonRpc.isBodyTooLarge(long), 'a hundred logs in 4 KB fail as logs too large');
  t.same(blocksOf(await logsOf({ cap: 10_000, blocks: blocks.slice(0, 2), asked: [] }, [ 0, 9_999_999 ], 4_096)), blocks.slice(0, 2),
    'and two are the logs');
});

/*
 * The evaluator may give evmRpc two reads in one batch, as the working-set
 * evaluator does with batching on, where the recursive one gives it each
 * alone, and evmRpc asks each in a request of its own. Either way each read takes at most `maxBytes` of its own
 * answer: an answer longer than that fails as logs too large beside an empty
 * one, and two answers within it are each read, however long they are
 * together, as the logs of their own reads, whichever is answered first. Of
 * two requests that fail, an answer too long or one not served, the failure
 * is the older read's, as when the reads are asked one after another.
 */
for (const mode of [ { evaluatorAlgorithm: 'recursive' }, { evaluatorAlgorithm: 'workingset', batchingEnabled: true } ] as const) {
  t.test(`each of two reads takes at most maxBytes of its answer, batched or not (${mode.evaluatorAlgorithm})`, async t => {
    const maxBytes = 10 * JSON.stringify(logAt(7, 0)).length;
    // two reads at once, one of `older` logs from block 7 and one of `newer` from block 10,000,007: their logs, or why they failed
    async function bothReads(older: number, newer: number, answers: Pick<Node, 'late' | 'down'> = {}) {
      const blocks = [ ...Array.from({ length: older }, (_, index) => 7 + index), ...Array.from({ length: newer }, (_, index) => 10_000_007 + index) ];
      serve({ cap: 10_000, blocks, asked: [], ...answers });
      const evaluator = Evaluator.instantiate<evm.EthGetLogs>(evm.applyIndexBias('default', evm) as any, {
        cache: new MemoryCache({}, [ BigFixnum.JsonReviver, BigNumber.JsonReviver ]),
        debug,
        flags: mode,
      });
      const read = (blockRange: [ number, number ]) => evaluator.pull1({ ethGetLogs: {
        apiHost: 'api.test', nodeHost: 'node.test', nodeKey: 'key', network: 'base-mainnet',
        addresses: [ CONTRACT ], filter: [ [ TOPIC ] ], blockRange, maxBytes,
      } });
      return evaluator.evaluate(evaluator.join([
        [ read([ 0, 9_999_999 ]), read([ 10_000_000, 19_999_999 ]) ],
        ([ older, newer ]) => [ ...older, ...newer ],
      ])).then(logs => logs, (error: unknown) => error);
    }
    const long = await bothReads(15, 0);
    t.ok(isLogsTooLarge(long) && jsonRpc.isBodyTooLarge(long) && long.maxBytes === maxBytes, 'an answer of 1.5 × maxBytes beside an empty one fails as logs too large',
      { failure: long instanceof Error ? long.message : long });
    const within = await bothReads(8, 8, { late: [ 0 ] });
    t.same(Array.isArray(within) ? blocksOf(within) : within, [ ...Array.from({ length: 8 }, (_, index) => 7 + index), ...Array.from({ length: 8 }, (_, index) => 10_000_007 + index) ],
      'two of 0.8 × maxBytes each are read, each as the logs of its own read, the older answered last');
    const longFirst = await bothReads(15, 0, { down: [ 10_000_000 ] });
    t.ok(isLogsTooLarge(longFirst), 'an answer of 1.5 × maxBytes before a read not served fails as logs too large',
      { failure: longFirst instanceof Error ? longFirst.message : longFirst });
    const downFirst = await bothReads(0, 15, { late: [ 0 ], down: [ 0 ] });
    t.ok(jsonRpc.isNotServed(downFirst) && !isLogsTooLarge(downFirst), 'a read not served, answered last, before an answer of 1.5 × maxBytes fails as not served',
      { failure: downFirst instanceof Error ? downFirst.message : downFirst });
  });
}
