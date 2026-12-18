import t from 'tap';

import { Interface, defaultAbiCoder } from '@ethersproject/abi';

import * as Debug    from '../../../../lib/debug-log.js';
import * as Flags    from '../../../../lib/flags.js';
import * as Fallible from '../../../../lib/fallible/fallible.js';
import * as jsonRpc  from '../../../../lib/json-rpc.js';

import * as KnownNetwork from '../../../../lib/well-known/networks/network.js';

import * as evm from '../../../../lib/computations/evm.js';
import { evmRpcUnpacked } from '../../../../lib/computations/evm/rpc.js';
import {
  DEPLOYED_AT,
  MULTICALL3,
  READS_PER_CALL,
  decodeAggregate3,
  encodeAggregate3,
  pack,
  revertOf,
} from '../../../../lib/computations/evm/multicall.js';

import { COMET, fakeNode, serve } from '../../../util/fake-node.js';
import { AGGREGATE3, readsOf } from '../../../util/multicall.js';
import { loadRegistrySnapshotFixture } from '../../../util/registry-fixture.js';

import '../../../../shim/node-self.js';

/*
 * The reads of a batch packed into Multicall3 (lib/computations/evm/multicall.ts):
 * its coder against ethers', which packs and unpacks what the fake nodes
 * answer; which calls are packed; and how each read is answered from what the
 * node answered the call that carried it.
 */
const debug = Debug.MakeLogger([]).configure(process.env);

const network = 'ethereum-mainnet' as const;
const block   = '0x1312d00'; // 20,000,000
const USDC    = '0xc3d688b66703497daa19211eedff47f25384cdc3';
const WBTC    = '0xe85dc543813b8c2cfeaac371517b925a166a9293';

const read = (to: string, data: string, at = block): jsonRpc.Call => ({ method: 'eth_call', params: [ { to, data }, at ] });

const totalSupply = COMET.encodeFunctionData('totalSupply');
const totalBorrow = COMET.encodeFunctionData('totalBorrow');

const ERROR = new Interface([ 'function Error(string)' ]);
const reason = (text: string) => ERROR.encodeFunctionData('Error', [ text ]);

t.test('aggregate3 is coded as ethers codes it', async t => {
  t.equal(AGGREGATE3.getSighash('aggregate3'), encodeAggregate3([]).slice(0, 10), 'under its selector');
  const reads = [
    { to: USDC, data: '0x' },
    { to: '0xe85Dc543813B8c2CFEaAc371517b925a166a9293', data: totalSupply },
    { to: WBTC, data: `0x${'ab'.repeat(33)}` },
    { to: USDC, data: COMET.encodeFunctionData('getPrice', [ WBTC ]) },
    { to: USDC, data: `0x${'cd'.repeat(100)}` },
  ];
  for (let count = 1; count <= reads.length; count++) {
    const some = reads.slice(0, count);
    t.equal(
      encodeAggregate3(some),
      AGGREGATE3.encodeFunctionData('aggregate3', [ some.map(({ to, data }) => [ to, true, data ]) ]).toLowerCase(),
      `${count} reads, each allowed to fail`,
    );
  }

  const answers = [
    { success: true,  returnData: '0x' },
    { success: false, returnData: reason('no') },
    { success: true,  returnData: `0x${'ef'.repeat(33)}` },
    { success: false, returnData: '0x' },
    { success: true,  returnData: defaultAbiCoder.encode([ 'uint256' ], [ 7 ]) },
  ];
  const result = AGGREGATE3.encodeFunctionResult('aggregate3', [ answers.map(({ success, returnData }) => [ success, returnData ]) ]);
  t.strictSame(decodeAggregate3(result, answers.length), answers, 'and its result is read as ethers writes it');
});

t.test('what is not the result of aggregate3 is no result', async t => {
  const result = AGGREGATE3.encodeFunctionResult('aggregate3', [ [ [ true, totalSupply ], [ false, '0x' ] ] ]);
  const word   = (at: number) => result.slice(2 + 64 * at, 2 + 64 * (at + 1));
  const words  = (result.length - 2) / 64;
  const with_  = (at: number, value: string) => `0x${[ ...Array(words).keys() ].map(index => index === at ? value : word(index)).join('')}`;
  const three = AGGREGATE3.encodeFunctionResult('aggregate3', [ [ [ true, totalSupply ], [ false, '0x' ], [ true, '0x' ] ] ]);
  const cases: Array<[ string, unknown, number ]> = [
    [ 'fewer results than reads',        result,                              3 ],
    [ 'more results than reads',         three,                               2 ],
    [ 'a result cut short',              result.slice(0, -64),                2 ],
    [ 'a success that is not a bool',    with_(4, '2'.padStart(64, '0')),     2 ],
    [ 'an offset past the end',          with_(2, '400'.padStart(64, '0')),   2 ],
    [ 'an offset too large to be one',   with_(0, `1${'0'.repeat(61)}20`),    2 ],
    [ 'a length past the end',           with_(6, '400'.padStart(64, '0')),   2 ],
    [ 'no hex',                          '0xzz',                              2 ],
    [ 'half a byte',                     `${result}0`,                        2 ],
    [ 'nothing',                         '0x',                                2 ],
    [ 'no string',                       null,                                2 ],
  ];
  t.ok(decodeAggregate3(result, 2) !== undefined, 'where the result itself is read');
  for (const [ what, answer, count ] of cases) {
    t.equal(decodeAggregate3(answer as string, count), undefined, what);
  }
});

/*
 * Solidity lays a result out one way only. A node that answers in any other
 * layout is wrong, or did not run aggregate3, and nothing it answered is read
 * as a read's answer: not an element read from the offsets themselves, not
 * one element as two reads, and not a word moved anywhere the layout fixes.
 */
t.test('the result of aggregate3 is read only as Solidity lays it out', async t => {
  const answers = [
    { success: true,  returnData: totalSupply },
    { success: false, returnData: '0x' },
    { success: true,  returnData: `0x${'ab'.repeat(33)}` },
  ];
  const result = AGGREGATE3.encodeFunctionResult('aggregate3', [ answers.map(({ success, returnData }) => [ success, returnData ]) ]);
  t.strictSame(decodeAggregate3(result, answers.length), answers, 'as ethers lays it out');

  const words = result.slice(2).match(/.{64}/g)!;
  const word  = (value: number) => value.toString(16).padStart(64, '0');
  const with_ = (at: number, value: string) => `0x${words.map((other, index) => index === at ? value : other).join('')}`;
  t.equal(decodeAggregate3(`0x${word(32)}${word(2)}${word(0)}${word(0)}`, 2), undefined, 'two elements read from the offsets themselves');
  t.equal(decodeAggregate3(with_(3, words[2]!), answers.length), undefined, 'two reads answered from one element');
  t.equal(decodeAggregate3(`${result}${word(0)}`, answers.length), undefined, 'a word after the last element');
  t.equal(decodeAggregate3(with_(8, `${totalSupply.slice(2)}${'0'.repeat(55)}1`), answers.length), undefined, 'padding that is not zeros');

  // the words that place the others: the array's offset and length, the offsets of its elements, and where each element's data begins and how long it is
  const placing = [ 0, 1 ];
  let element = 2 + answers.length;
  answers.forEach(({ returnData }, index) => {
    placing.push(2 + index, element + 1, element + 2);
    element += 3 + Math.ceil((returnData.length - 2) / 64);
  });
  t.equal(element, words.length, 'every word of the result is counted');
  for (const at of placing) {
    const value = Number.parseInt(words[at]!, 16);
    for (const moved of new Set([ 0, value - 32, value + 32 ])) {
      if (moved >= 0 && moved !== value) {
        t.equal(decodeAggregate3(with_(at, word(moved)), answers.length), undefined, `word ${at} moved from ${value} to ${moved}`);
      }
    }
  }

  const upper = `0x${result.slice(2).toUpperCase()}`;
  t.strictSame(decodeAggregate3(upper, answers.length)?.map(({ success, returnData }) => ({ success, returnData: returnData.toLowerCase() })),
    answers, 'whatever the case of its hex');
});

t.test('a read that reverted is answered as a node answers a revert', async t => {
  t.strictSame(revertOf(reason('Insufficient balance')),
    { code: 3, message: 'execution reverted: Insufficient balance', data: reason('Insufficient balance') }, 'with the reason of an Error(string)');
  t.strictSame(revertOf('0x13be252b'), { code: 3, message: 'execution reverted', data: '0x13be252b' }, 'and without one for any other data');
  t.strictSame(revertOf('0x'), { code: 3, message: 'execution reverted', data: '0x' }, 'or none');
  t.strictSame(revertOf('0x08c379a0'), { code: 3, message: 'execution reverted', data: '0x08c379a0' }, 'or an Error(string) with no string');
  const upper = `0x${reason('Insufficient balance').slice(2).toUpperCase()}`;
  t.strictSame(revertOf(upper), { code: 3, message: 'execution reverted: Insufficient balance', data: upper },
    'with the reason whatever the case of the hex, and the data as it came');
  for (const data of [ reason('no'), '0x13be252b', '0x' ]) {
    t.ok(jsonRpc.isExecutionReverted(revertOf(data)), `a revert for ${data.slice(0, 10)}`);
  }
});

t.test('the reads of a block go in one call, and every other call as it was asked', async t => {
  const asked: jsonRpc.Call[] = [
    { method: 'eth_getBlockByNumber', params: [ block, false ] },
    read(USDC, totalSupply),
    read(USDC, totalSupply, '0x1312d01'),
    read(WBTC, totalBorrow),
    read(WBTC, totalBorrow, '0x1312d01'),
    { method: 'eth_getLogs', params: [ { address: [ USDC ], fromBlock: block, toBlock: block, topics: [] } ] },
  ];
  const packing = pack(network, asked)!;
  t.strictSame(packing.calls.map(call => [ call.method, call.params[0].to ?? call.params[0], call.params[1] ]), [
    [ 'eth_getBlockByNumber', block,      false ],
    [ 'eth_call',             MULTICALL3, block ],
    [ 'eth_call',             MULTICALL3, '0x1312d01' ],
    [ 'eth_getLogs',          asked[5]!.params[0], undefined ],
  ], 'each block\'s reads in place of the first of them');
  t.strictSame(readsOf(packing.calls[1] as any).map(({ params }) => [ params[0].to.toLowerCase(), params[0].data, params[1] ]),
    [ [ USDC, totalSupply, block ], [ WBTC, totalBorrow, block ] ], 'which carries them in their order');

  const value = (n: number) => defaultAbiCoder.encode([ 'uint256' ], [ n ]);
  const result = (...answers: Array<[ boolean, string ]>) => AGGREGATE3.encodeFunctionResult('aggregate3', [ answers ]);
  const answers = packing.answers([
    { jsonrpc: '2.0', id: 0, result: { number: block } },
    { jsonrpc: '2.0', id: 1, result: result([ true, value(1) ], [ false, reason('paused') ]) },
    { jsonrpc: '2.0', id: 2, result: result([ true, value(3) ], [ true, value(4) ]) },
    { jsonrpc: '2.0', id: 3, result: [] },
  ]);
  t.strictSame(answers, [
    { jsonrpc: '2.0', id: 0, result: { number: block } },
    { jsonrpc: '2.0', id: 1, result: value(1) },
    { jsonrpc: '2.0', id: 2, result: value(3) },
    { jsonrpc: '2.0', id: 3, error: { code: 3, message: 'execution reverted: paused', data: reason('paused') } },
    { jsonrpc: '2.0', id: 4, result: value(4) },
    { jsonrpc: '2.0', id: 5, result: [] },
  ], 'and each call is answered in its place, as the node would answer it alone');
});

t.test('a call carries a hundred reads at most, and a read alone goes as it was asked', async t => {
  const reads = (count: number, at = block) => Array.from({ length: count }, (_, index) => read(USDC, `${totalSupply}${index.toString(16).padStart(64, '0')}`, at));
  const sizes = (asked: jsonRpc.Call[]) => pack(network, asked)?.calls.map(call => call.params[0].to === MULTICALL3 ? readsOf(call as any).length : 'alone');

  t.equal(READS_PER_CALL, 100);
  t.strictSame(sizes(reads(250)), [ 100, 100, 50 ]);
  t.strictSame(sizes(reads(101)), [ 100, 'alone' ], 'the one read past a hundred as it was asked');
  t.strictSame(sizes([ ...reads(1), ...reads(2, '0x1312d01') ]), [ 'alone', 2 ]);
  t.equal(pack(network, [ ...reads(1), ...reads(1, '0x1312d01') ]), undefined, 'and a batch with no two reads of a block as it was asked');
});

t.test('only a read of data at a numbered block, on a network Multicall3 was deployed to by then, is packed', async t => {
  const at = (number: number) => `0x${number.toString(16)}`;
  const pair = (one: jsonRpc.Call, other = read(WBTC, totalBorrow, one.params[1])) => pack(network, [ one, other ]);

  t.ok(pair(read(USDC, totalSupply, at(14_353_601))), 'from the block Multicall3 was deployed at');
  t.equal(pair(read(USDC, totalSupply, at(14_353_600))), undefined, 'not before it');
  t.equal(pack('ethereum-sepolia', [ read(USDC, totalSupply), read(WBTC, totalBorrow) ]), undefined, 'nor on a network not listed');
  t.equal(pair(read(USDC, totalSupply, 'latest'), read(WBTC, totalBorrow, 'latest')), undefined, 'nor at a block named otherwise');
  t.equal(pair({ method: 'eth_call', params: [ { to: USDC, data: totalSupply, from: WBTC }, block ] }), undefined, 'nor with a sender');
  t.equal(pair({ method: 'eth_call', params: [ { to: USDC, data: totalSupply, gas: '0x1' }, block ] }), undefined, 'or gas');
  t.equal(pair({ method: 'eth_call', params: [ { to: 'usdc', data: totalSupply }, block ] }), undefined, 'or to what is not an address');
  t.equal(pair({ method: 'eth_call', params: [ { to: USDC, data: '0x123' }, block ] }), undefined, 'or of half a byte');
  t.equal(pair({ ...read(USDC, totalSupply), id: 7 }), undefined, 'and a batch with a call that names its id is sent as it was asked');
  const mainnets = KnownNetwork.networks.map(KnownNetwork.canonicalNameOf).filter(name => !KnownNetwork.isNameOfTestnet(name));
  t.strictSame(Object.keys(DEPLOYED_AT).sort(), mainnets.sort(), 'Multicall3 is listed on every mainnet');
});

t.test('a failed aggregate3 call fails each of its reads, never as a revert', async t => {
  const asked   = [ read(USDC, totalSupply), read(WBTC, totalBorrow) ];
  const answers = (response: { result?: unknown, error?: jsonRpc.Error }) => pack(network, asked)!.answers([ { jsonrpc: '2.0', id: 0, ...response } as never ]);

  const notFound = { code: -32000, message: 'header not found' };
  t.strictSame(answers({ error: notFound }).map(({ error }) => error), [ notFound, notFound ], 'as the node failed it');

  const failed = answers({ error: { code: 3, message: 'execution reverted', data: '0x' } }).map(({ error }) => error!);
  t.strictSame(failed.map(({ message }) => message), [ 'aggregate3 reverted: execution reverted', 'aggregate3 reverted: execution reverted' ],
    'a revert of aggregate3 itself as a call the node did not serve');
  t.ok(failed.every(error => !jsonRpc.isExecutionReverted(error)));

  const unread = 'aggregate3 answered with what is not the result of 2 reads';
  for (const [ what, result ] of [
    [ 'no data',          '0x' ],
    [ 'one read\'s result', AGGREGATE3.encodeFunctionResult('aggregate3', [ [ [ true, '0x' ] ] ]) ],
    [ 'a number',         7 ],
  ] as const) {
    const errors = answers({ result }).map(({ error }) => error!);
    t.strictSame(errors.map(({ code, message }) => [ code, message ]), [ [ -32603, unread ], [ -32603, unread ] ], `and an answer that is not its result: ${what}`);
    t.ok(errors.every(error => !jsonRpc.isExecutionReverted(error)));
  }
});

/*
 * Through evmRpc against the fake node: the packed reads are answered as the
 * same reads sent one call each, a revert among them, in fewer calls. A read
 * the node could not serve fails every read of its block, where alone it
 * failed only itself: the node fails the one call that made them all.
 */
t.test('packed reads are answered as the same reads sent one call each', async t => {
  const snapshot = loadRegistrySnapshotFixture();
  const frame    = { apiHost: '', nodeHost: 'node.test', nodeKey: 'key', network };
  const items    = [
    { method: 'eth_getBlockByNumber', params: [ 'latest', false ] },
    read(USDC, totalSupply),
    read(USDC, totalBorrow),
    read(WBTC, totalSupply),
    read(WBTC, COMET.encodeFunctionData('numAssets')),
  ];
  const through = async (computation: typeof evm.evmRpc, script: Parameters<typeof fakeNode>[2] = {}) => {
    const node = fakeNode(snapshot, { number: 30_000_000, timestamp: 1_790_000_000 }, script);
    serve(t, node);
    const answered = Fallible.must(await computation.compute({ frame, items } as never, debug, 'evmRpc')) as jsonRpc.Response[];
    return { answered, sent: node.requests.map(({ sent }) => sent) };
  };

  const packed   = await through(evm.evmRpc);
  const unpacked = await through(evmRpcUnpacked);
  t.strictSame(packed.answered, unpacked.answered, 'the same answers');
  t.strictSame([ packed.sent, unpacked.sent ], [ [ 2 ], [ 5 ] ], 'in two calls rather than five');

  const reverting = { answer: ({ comet, name }: { comet: string, name: string }) => comet === WBTC && name === 'totalSupply' ? 'revert' as const : undefined };
  t.strictSame((await through(evm.evmRpc, reverting)).answered, (await through(evmRpcUnpacked, reverting)).answered, 'a revert among them too');

  const failing = { answer: ({ comet, name }: { comet: string, name: string }) => comet === WBTC && name === 'totalSupply' ? 'fail' as const : undefined };
  const failures = (answered: jsonRpc.Response[]) => answered.map(({ error }) => error?.message ?? 'answered');
  t.strictSame(failures((await through(evmRpcUnpacked, failing)).answered), [ 'answered', 'answered', 'answered', 'missing trie node', 'answered' ]);
  t.strictSame(failures((await through(evm.evmRpc, failing)).answered), [ 'answered', 'missing trie node', 'missing trie node', 'missing trie node', 'missing trie node' ],
    'and a read the node could not serve fails every read of its block');
});

t.test('FLAGS_MULTICALL_ENABLED=0 sends every read as a call of its own', async t => {
  t.equal(Flags.parseWithDefaults({}).isMulticallEnabled, true, 'which is packed by default');
  t.equal(Flags.parseWithDefaults({ FLAGS_MULTICALL_ENABLED: '0' }).isMulticallEnabled, false);
  t.equal(evm.applyFlags(Flags.parseWithDefaults({}), evm).evmRpc, evm.evmRpc);
  t.equal(evm.applyFlags(Flags.parseWithDefaults({ FLAGS_MULTICALL_ENABLED: '0' }), evm).evmRpc, evmRpcUnpacked);
  t.equal(evm.applyFlags(Flags.parseWithDefaults({ FLAGS_MULTICALL_ENABLED: '0', FLAGS_ETH_COMPUTATION_INDEX_BIAS: 'Everything' }), evm).ethCall.index,
    evm.applyIndexBias('Everything', evm).ethCall.index, 'beside the index bias the flags set');
  t.not(evm.applyIndexBias('Everything', evm).ethCall.index, evm.ethCall.index);
});
