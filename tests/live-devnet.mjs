// A live run on Solana devnet and Edgenet: a funded payer makes a vault for a test player, the official relayer
// sends one order, the player posts a second order on the Edgenet open relay yard, and it is read back from
// Edgenet. Run the open relay page against devnet afterwards to execute the yard order.
//   PROGRAM_ID=<id> PAYER_KEY=payer.json RELAYER_KEY=relayer.json node tests/live-devnet.mjs
// The relayer must be running (npm run relayer) with the same program and network. With a proxy, set NODE_USE_ENV_PROXY=1.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import {
  createSolanaRpc, address, createKeyPairSignerFromBytes, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, signTransactionMessageWithSigners,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, AccountRole, generateKeyPairSigner,
} from '@solana/kit'
import { vaultFor, encodeOrder, signOrder, vaultState, NETWORK } from '../sdk/order.mjs'
import { edgenetKey, postToYard, readYard, rpc as edgenet, EDGENET } from '../sdk/yard.mjs'

const env = process.env
const RPC = env.RPC_URL || 'https://api.devnet.solana.com', RELAY = env.RELAY || 'http://127.0.0.1:8787'
const program = address(env.PROGRAM_ID)
const rpc = createSolanaRpc(RPC)
const payer = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(env.PAYER_KEY, 'utf8'))))
const SOL = 1_000_000_000n
const wait = ms => new Promise(r => setTimeout(r, ms))
const b64 = u => Buffer.from(u).toString('base64')
const bal = async a => (await rpc.getBalance(a).send()).value

// the test player: a seed kept next to the payer key, so a rerun is the same player
const seedFile = env.PLAYER_SEED || env.PAYER_KEY.replace(/[^/]*$/, 'devnet-test-player-seed.hex')
if (!existsSync(seedFile)) writeFileSync(seedFile, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'))
const player = edgenetKey(new Uint8Array(Buffer.from(readFileSync(seedFile, 'utf8').trim(), 'hex')))
const { vault } = await vaultFor(program, player.keys.publicKey)
console.log('player on Edgenet', player.address, '· vault on devnet', vault)

async function transfer(to, lamports) {
  const data = new Uint8Array(12); new DataView(data.buffer).setUint32(0, 2, true); new DataView(data.buffer).setBigUint64(4, lamports, true)
  const ix = { programAddress: address('11111111111111111111111111111111'), accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer }, { address: to, role: AccountRole.WRITABLE }], data }
  const { value: bh } = await rpc.getLatestBlockhash().send()
  const tx = await signTransactionMessageWithSigners(pipe(createTransactionMessage({ version: 0 }), m => setTransactionMessageFeePayerSigner(payer, m), m => setTransactionMessageLifetimeUsingBlockhash(bh, m), m => appendTransactionMessageInstructions([ix], m)))
  await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: 'base64' }).send()
  const sig = getSignatureFromTransaction(tx)
  for (let i = 0; i < 60; i++) { await wait(1000); const { value: [s] } = await rpc.getSignatureStatuses([sig]).send(); if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') return sig }
  throw new Error('transfer not confirmed')
}
const post = async (path, body) => { const r = await fetch(RELAY + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) } }
const get = async path => (await fetch(RELAY + path)).json()

// 1. the vault: fund its address, then the relayer makes it
let info = await get('/vault/' + encodeURIComponent(b64(player.keys.publicKey)))
if (info.state !== 'open') {
  if (BigInt(info.balance) < BigInt(info.rent) + SOL / 20n) { console.log('funding the vault address…', await transfer(vault, BigInt(info.rent) + SOL / 10n)) }
  const made = await post('/vault', { publicKey: b64(player.keys.publicKey) })
  console.log('make vault →', made)
  assert.ok(made.signature, made.error)
  info = await get('/vault/' + encodeURIComponent(b64(player.keys.publicKey)))
}
console.log('vault', info)
assert.equal(info.state, 'open')
let next = BigInt(info.next)

// 2. one order through the official relayer
const dest = env.DEST ? address(env.DEST) : (await generateKeyPairSigner()).address
const now = BigInt(Math.floor(Date.now() / 1000))
const o1 = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: next, expires: now + 3600n, destination: dest, amount: SOL / 100n, fee: 20_000n })
const r1 = await post('/order', { order: b64(o1), signature: b64(signOrder(o1, player.keys.secretKey)) })
console.log('official relayer, send 0.01 SOL →', r1)
assert.ok(r1.signature, r1.error)
assert.ok(await bal(dest) >= SOL / 100n)
next++

// 3. the next order on the Edgenet open relay yard, posted with the player's own ML-DSA key
if ((await edgenet('getBalance', [player.address])).value < 1e8) {
  console.log('Edgenet airdrop for the player…', await edgenet('requestAirdrop', [player.address, 1e9]))
  for (let i = 0; i < 30 && (await edgenet('getBalance', [player.address])).value < 1e8; i++) await wait(1000)
}
const o2 = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: next, expires: now + 6n * 3600n, destination: dest, amount: SOL / 50n, fee: 30_000n })
const s2 = signOrder(o2, player.keys.secretKey)
const yardTx = await postToYard(player, o2, s2)
console.log('posted to the Edgenet yard →', yardTx)
let found
for (let i = 0; i < 40 && !found; i++) {
  await wait(1500)
  found = (await readYard({ limit: 50 })).find(p => Buffer.from(p.order).equals(Buffer.from(o2)))
}
assert.ok(found, 'the order is in the yard')
console.log('read back from Edgenet: order #' + next, 'in', found.tx)
console.log(`\nlive checks passed. Open the page to execute order #${next}:`)
console.log(`  index.html?network=devnet&program=${program}`)
