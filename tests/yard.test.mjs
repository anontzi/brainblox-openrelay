// The open relay yard: memo format and the size of a yard post.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { yardMemo, parseYardMemo, postToYard, readYard, YARD, b58 } from '../sdk/yard.mjs'
import { encodeOrder, signOrder, newKey, NETWORK } from '../sdk/order.mjs'

const program = '11111111111111111111111111111111', vault = 'SysvarRent111111111111111111111111111111111'
const key = newKey(new Uint8Array(32).fill(1))
const order = encodeOrder({ network: NETWORK.devnet, program, vault, number: 3n, expires: 2000000000n, destination: vault, amount: 5n, fee: 6n })
const signature = signOrder(order, key.secretKey)

test('a yard memo round-trips the order and its signature', () => {
  const memo = yardMemo(order, signature)
  assert.ok(memo.startsWith('brainblox openrelay devnet | '))
  assert.equal(parseYardMemo(memo).network, 'devnet')
  for (const m of [memo, `[${memo.length}] ${memo}`]) {
    const p = parseYardMemo(m)
    assert.deepEqual([...p.order], [...order])
    assert.deepEqual([...p.signature], [...signature])
  }
  assert.equal(parseYardMemo('brainblox xp | total 5'), null)
  assert.equal(parseYardMemo('brainblox openrelay | bm90IGFuIG9yZGVy'), null)
  // memos from before the network name are still read
  assert.deepEqual([...parseYardMemo(memo.replace('brainblox openrelay devnet | ', 'brainblox openrelay | ')).order], [...order])
  // a name that does not match the signed network byte is refused
  assert.equal(parseYardMemo(memo.replace(' devnet | ', ' mainnet | ')), null)
})

test('a yard post fits in an Edgenet v2 transaction (8,192 bytes) and is a valid ML-DSA signature', async () => {
  // a game-style key: typed-signer address and bump are only used as bytes here
  const k = { keys: key, addr: new Uint8Array(32).fill(9), bump: 255 }
  let sent
  globalThis.fetch = async (_, { body }) => {
    const { method, params } = JSON.parse(body)
    if (method === 'getLatestBlockhash') return new Response(JSON.stringify({ result: { value: { blockhash: b58(new Uint8Array(32).fill(4)) } } }))
    sent = Uint8Array.from(atob(params[0]), c => c.charCodeAt(0))
    return new Response(JSON.stringify({ result: 'sig' }))
  }
  await postToYard(k, order, signature, 'http://x')
  console.log(`  yard post: ${sent.length} bytes`)
  assert.ok(sent.length < 8192)
  assert.equal(sent[0], 130)
  const msgLen = sent.length - 2 - 1312 - 2420
  assert.ok(ml_dsa44.verify(sent.subarray(sent.length - 2420), sent.subarray(0, msgLen), key.publicKey, { context: k.addr }))
  assert.deepEqual([...sent.subarray(42 + 96, 42 + 128)], [...YARD], 'the yard account is listed')
  // and the raw transaction reads back as an order
  const len = sent[184] | (sent[185] << 8)
  assert.ok(parseYardMemo(new TextDecoder().decode(sent.subarray(200, 200 + len))))
})

test('reading the yard falls back to the raw transaction when the memo is cut short', async () => {
  const k = { keys: key, addr: new Uint8Array(32).fill(9), bump: 255 }
  let raw
  globalThis.fetch = async (_, { body }) => {
    const { method, params } = JSON.parse(body)
    if (method === 'getLatestBlockhash') return new Response(JSON.stringify({ result: { value: { blockhash: b58(new Uint8Array(32).fill(4)) } } }))
    if (method === 'sendTransaction') { raw = params[0]; return new Response(JSON.stringify({ result: 'sig1' })) }
    if (method === 'getSignaturesForAddress') return new Response(JSON.stringify({ result: [{ signature: 'sig1', memo: '[3460] brainblox openrelay | AAAA', blockTime: 7 }, { signature: 'sig2', memo: 'hello', blockTime: 6 }] }))
    if (method === 'getTransaction') return new Response(JSON.stringify({ result: { transaction: [raw, 'base64'] } }))
  }
  await postToYard(k, order, signature, 'http://x')
  const list = await readYard({ url: 'http://x' })
  assert.equal(list.length, 1)
  assert.equal(list[0].tx, 'sig1')
  assert.deepEqual([...list[0].order], [...order])
})

test('the yard reads both order versions: 158-byte (first program) and 238-byte (mainnet program) orders', async () => {
  const { encodeOrder, NETWORK, KIND } = await import('../sdk/order.mjs')
  const { yardMemo, parseYardMemo } = await import('../sdk/yard.mjs')
  const base = { network: NETWORK.devnet, program: '11111111111111111111111111111111', vault: '11111111111111111111111111111111', number: 0n, expires: 1n, kind: KIND.sendSol, destination: '11111111111111111111111111111111', amount: 1n, fee: 1n }
  for (const [version, len] of [[1, 158], [2, 238]]) {
    const order = encodeOrder({ ...base, version })
    const p = parseYardMemo(yardMemo(order, new Uint8Array(2420)))
    assert.equal(p.order.length, len)
    assert.equal(p.network, 'devnet')
  }
  assert.equal(parseYardMemo(yardMemo(new Uint8Array(200), new Uint8Array(2420))), null)
})
