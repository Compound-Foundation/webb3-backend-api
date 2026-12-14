import { Interface } from '@ethersproject/abi';

import * as jsonRpc from '../../lib/json-rpc.js';
import { MULTICALL3, READS_PER_CALL } from '../../lib/computations/evm/multicall.js';

/*
 * Multicall3's aggregate3 as a fake node answers it, through ethers' coder
 * rather than the worker's own (lib/computations/evm/multicall.ts). Each read
 * is answered on its own. A read that reverts fails in its place, and a read
 * the node could not serve fails the whole call, as a node fails the one
 * eth_call that makes every read.
 */
const AGGREGATE3 = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);

type Call   = { id?: number | string, jsonrpc?: string, method: string, params: any[] };
type Answer = { result?: unknown, error?: jsonRpc.Error };

function isAggregate3(call: Call): boolean {
  return call.method === 'eth_call' && String(call.params[0]?.to).toLowerCase() === MULTICALL3.toLowerCase();
}

// the reads of an aggregate3 call, each as an eth_call of its own at the call's block; any other call as it is
function readsOf(call: Call): Call[] {
  if (!isAggregate3(call)) {
    return [ call ];
  }
  const [ reads ] = AGGREGATE3.decodeFunctionData('aggregate3', call.params[0].data);
  return (reads as Array<{ target: string, callData: string }>).map(({ target, callData }, index) => ({
    id:     index,
    method: 'eth_call',
    params: [ { to: target, data: callData }, call.params[1] ],
  }));
}

// what a node answers an aggregate3 call with, of the answers `answer` gives its reads
function answerAggregate3(call: Call, answer: (read: Call) => Answer): Answer {
  const results: Array<[ boolean, string ]> = [];
  for (const read of readsOf(call)) {
    const { result, error } = answer(read);
    if (error !== undefined && !jsonRpc.isExecutionReverted(error)) {
      return { error };
    }
    results.push(error === undefined ? [ true, result as string ] : [ false, String(error.data ?? '0x') ]);
  }
  return { result: AGGREGATE3.encodeFunctionResult('aggregate3', [ results ]) };
}

/*
 * How many calls a request of `calls` sends when the reads of each block go
 * in one aggregate3 call, a hundred to a call at most: what a provider bills
 * for it.
 */
function packedCount(calls: Call[]): number {
  const reads = new Map<string, number>();
  let others = 0;
  for (const { method, params } of calls) {
    if (method === 'eth_call') {
      reads.set(String(params[1]), (reads.get(String(params[1])) ?? 0) + 1);
    } else {
      others += 1;
    }
  }
  return others + [ ...reads.values() ].reduce((sum, count) => sum + Math.ceil(count / READS_PER_CALL), 0);
}

export type { Answer, Call };
export { AGGREGATE3, answerAggregate3, isAggregate3, packedCount, readsOf };
