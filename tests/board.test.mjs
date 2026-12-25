// The open relay board: memo format and the size of a board post.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { boardMemo, parseBoardMemo, postToBoard, readBoard, BOARD, b58 } from '../sdk/board.mjs'
import { encodeOrder, signOrder, newKey, NETWORK } from '../sdk/order.mjs'

const program = '11111111111111111111111111111111', vault = 'SysvarRent111111111111111111111111111111111'
const key = newKey(new Uint8Array(32).fill(1))
const order = encodeOrder({ network: NETWORK.devnet, program, vault, number: 3n, expires: 2000000000n, destination: vault, amount: 5n, fee: 6n })
const signature = signOrder(order, key.secretKey)

test('a board memo round-trips the order and its signature', () => {
  const memo = boardMemo(order, signature)
  assert.ok(memo.startsWith('brainblox openrelay | '))
  for (const m of [memo, `[${memo.length}] ${memo}`]) {
    const p = parseBoardMemo(m)
    assert.deepEqual([...p.order], [...order])
    assert.deepEqual([...p.signature], [...signature])
  }
  assert.equal(parseBoardMemo('brainblox xp | total 5'), null)
  assert.equal(parseBoardMemo('brainblox openrelay | bm90IGFuIG9yZGVy'), null)
})

test('a board post fits in an Edgenet v2 transaction (8,192 bytes) and is a valid ML-DSA signature', async () => {
  // a game-style key: typed-signer address and bump are only used as bytes here
  const k = { keys: key, addr: new Uint8Array(32).fill(9), bump: 255 }
  let sent
  globalThis.fetch = async (_, { body }) => {
    const { method, params } = JSON.parse(body)
    if (method === 'getLatestBlockhash') return new Response(JSON.stringify({ result: { value: { blockhash: b58(new Uint8Array(32).fill(4)) } } }))
    sent = Uint8Array.from(atob(params[0]), c => c.charCodeAt(0))
    return new Response(JSON.stringify({ result: 'sig' }))
  }
  await postToBoard(k, order, signature, 'http://x')
  console.log(`  board post: ${sent.length} bytes`)
  assert.ok(sent.length < 8192)
  assert.equal(sent[0], 130)
  const msgLen = sent.length - 2 - 1312 - 2420
  assert.ok(ml_dsa44.verify(sent.subarray(sent.length - 2420), sent.subarray(0, msgLen), key.publicKey, { context: k.addr }))
  assert.deepEqual([...sent.subarray(42 + 96, 42 + 128)], [...BOARD], 'the board account is listed')
  // and the raw transaction reads back as an order
  const len = sent[184] | (sent[185] << 8)
  assert.ok(parseBoardMemo(new TextDecoder().decode(sent.subarray(200, 200 + len))))
})

test('reading the board falls back to the raw transaction when the memo is cut short', async () => {
  const k = { keys: key, addr: new Uint8Array(32).fill(9), bump: 255 }
  let raw
  globalThis.fetch = async (_, { body }) => {
    const { method, params } = JSON.parse(body)
    if (method === 'getLatestBlockhash') return new Response(JSON.stringify({ result: { value: { blockhash: b58(new Uint8Array(32).fill(4)) } } }))
    if (method === 'sendTransaction') { raw = params[0]; return new Response(JSON.stringify({ result: 'sig1' })) }
    if (method === 'getSignaturesForAddress') return new Response(JSON.stringify({ result: [{ signature: 'sig1', memo: '[3460] brainblox openrelay | AAAA', blockTime: 7 }, { signature: 'sig2', memo: 'hello', blockTime: 6 }] }))
    if (method === 'getTransaction') return new Response(JSON.stringify({ result: { transaction: [raw, 'base64'] } }))
  }
  await postToBoard(k, order, signature, 'http://x')
  const list = await readBoard({ url: 'http://x' })
  assert.equal(list.length, 1)
  assert.equal(list[0].tx, 'sig1')
  assert.deepEqual([...list[0].order], [...order])
})
