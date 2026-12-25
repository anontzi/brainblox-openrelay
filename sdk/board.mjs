// The open relay board: signed orders posted as memos on Solana Edgenet, where anyone can pick one up
// and execute it (see index.html). No server of ours: the player's own ML-DSA-44 key posts the memo,
// as a native ML-DSA (SIMD-0759) v2 transaction, the same way the game syncs XP.
// Works in the browser and in Node.
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { ORDER_LEN, SIGNATURE_LEN } from './order.mjs'

export const EDGENET = 'https://edgenet.solana.com'
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
export const BOARD_SEED = 'brainblox open relay board v1'
/** Every board post lists this read-only account, so one query finds every order. */
export const BOARD = sha256(new TextEncoder().encode(BOARD_SEED))
export const PREFIX = 'brainblox openrelay | '

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
export function b58(buf) {
  let n = 0n; for (const b of buf) n = n * 256n + BigInt(b)
  let s = ''; while (n) { s = A[Number(n % 58n)] + s; n /= 58n }
  for (const b of buf) { if (b) break; s = '1' + s }
  return s
}
function unb58(s, len = 32) {
  let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c))
  const out = new Uint8Array(len); for (let i = len - 1; i >= 0; i--) { out[i] = Number(n & 255n); n >>= 8n }
  return out
}
const toB64 = u => { let s = ''; for (const b of u) s += String.fromCharCode(b); return btoa(s) }
const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const cat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length } return o }
const u32 = n => new Uint8Array(new Uint32Array([n]).buffer)
const u16 = n => new Uint8Array(new Uint16Array([n]).buffer)

const onCurve = a => { try { ed25519.Point.fromBytes(a); return true } catch { return false } }

/**
 * An Edgenet key from a 32-byte seed, in the same shape as the game's (edgenet.js keyFromSeed): the ML-DSA-44
 * keys, plus the player's typed-signer address on Edgenet (SIMD-0759) and its bump. The same seed (the game's
 * 24 words) gives the same key, so the vault key and the board key are one.
 */
export function edgenetKey(seed) {
  const keys = ml_dsa44.keygen(seed), kh = sha256(keys.publicKey), te = new TextEncoder()
  for (let bump = 255; bump >= 0; bump--) {
    const addr = sha256(cat(te.encode('typed-signer'), new Uint8Array([1]), kh, new Uint8Array([bump]), new Uint8Array(32), te.encode('ProgramDerivedAddress')))
    if (!onCurve(addr)) return { seed, keys, addr, bump, address: b58(addr) }
  }
}

/** The memo text for a signed order: the prefix, then base64 of order | signature (3,438 characters). */
export const boardMemo = (order, signature) => PREFIX + toB64(cat(order, signature))

/** The order and signature in a board memo, or null if the memo is not one. */
export function parseBoardMemo(text) {
  const t = String(text || '').replace(/^\[\d+\]\s*/, '')
  if (!t.startsWith(PREFIX)) return null
  try {
    const b = fromB64(t.slice(PREFIX.length))
    if (b.length !== ORDER_LEN + SIGNATURE_LEN) return null
    return { order: b.subarray(0, ORDER_LEN), signature: b.subarray(ORDER_LEN) }
  } catch { return null }
}

export async function rpc(method, params, url = EDGENET) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result
}

/**
 * Post a signed order to the board, signed only with the player's ML-DSA-44 key on Edgenet.
 * `key` is the game's key object: { keys: { publicKey, secretKey }, addr, bump } (see the game's edgenet.js).
 * The transaction sends 0 lamports to the player's own Edgenet address and carries the memo; about 7.4 KB,
 * under Edgenet's 8,192-byte limit for v2 transactions.
 */
export async function postToBoard(key, order, signature, url = EDGENET) {
  const { value } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }], url)
  const memo = new TextEncoder().encode(boardMemo(order, signature)), transfer = cat(u32(2), new Uint8Array(8))
  const msg = cat(new Uint8Array([130, 1, 0, 3]), u32(0b1100), unb58(value.blockhash), new Uint8Array([2, 4]), key.addr, new Uint8Array(32), unb58(MEMO_PROGRAM), BOARD,
    u32(1400000), u32(1048576), new Uint8Array([1, 2]), u16(transfer.length), new Uint8Array([2, 0]), u16(memo.length), new Uint8Array([0, 0]), transfer, memo)
  const sig = ml_dsa44.sign(msg, key.keys.secretKey, { context: key.addr })
  const tx = cat(msg, new Uint8Array([1, key.bump]), key.keys.publicKey, sig)
  return rpc('sendTransaction', [toB64(tx), { encoding: 'base64', skipPreflight: true }], url)
}

/** The memo of one of our own board posts, read from the raw transaction (memo length at byte 184, memo from byte 200). */
async function memoFromTx(sig, url) {
  const r = await rpc('getTransaction', [sig, { encoding: 'base64', maxSupportedTransactionVersion: 2 }], url).catch(() => null)
  if (!r?.transaction?.[0]) return null
  const tx = fromB64(r.transaction[0])
  if (tx[0] !== 130 || tx.length < 200) return null
  const len = tx[184] | (tx[185] << 8)
  return new TextDecoder().decode(tx.subarray(200, 200 + len))
}

/** The newest orders on the board: [{ tx, time, order, signature }], newest first. */
export async function readBoard({ url = EDGENET, limit = 200 } = {}) {
  const sigs = (await rpc('getSignaturesForAddress', [b58(BOARD), { limit }], url)).filter(s => !s.err)
  const out = []
  for (const s of sigs) {
    let found = parseBoardMemo(s.memo)
    if (!found && (!s.memo || String(s.memo).includes('brainblox openrelay'))) found = parseBoardMemo(await memoFromTx(s.signature, url))
    if (found) out.push({ tx: s.signature, time: s.blockTime || 0, ...found })
  }
  return out
}
