// End to end on a local validator: start solana-test-validator with the program, start the relayer,
// fund a vault address, make the vault through the relayer, send SOL, try a replay, then close the vault.
//   npm run build && node tests/relayer-e2e.mjs        (needs solana-test-validator and solana-keygen on PATH)
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createSolanaRpc, address, generateKeyPairSigner, lamports } from '@solana/kit'
import { newKey, vaultFor, encodeOrder, signOrder, NETWORK, KIND } from '../sdk/order.mjs'

const root = new URL('..', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'openrelay-'))
const SO = join(root, 'program/target/deploy/brainblox_openrelay.so')
const programKey = join(root, 'program/target/deploy/brainblox_openrelay-keypair.json')
const program = address(execFileSync('solana-keygen', ['pubkey', programKey]).toString().trim())
const relayerKey = join(dir, 'relayer.json')
execFileSync('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', relayerKey])
const relayerAddr = address(execFileSync('solana-keygen', ['pubkey', relayerKey]).toString().trim())

const RPC = 'http://127.0.0.1:8899', RELAY = 'http://127.0.0.1:8787', SOL = 1_000_000_000n
const procs = []
const stop = () => procs.forEach(p => p.kill('SIGINT'))
process.on('exit', stop)
const wait = ms => new Promise(r => setTimeout(r, ms))

console.log('starting the local validator with program', program)
procs.push(spawn('solana-test-validator', ['--reset', '--quiet', '--ledger', join(dir, 'ledger'), '--bpf-program', program, SO], { stdio: 'ignore' }))
const rpc = createSolanaRpc(RPC)
for (let i = 0; ; i++) { try { await rpc.getVersion().send(); break } catch { if (i > 60) throw new Error('validator did not start'); await wait(1000) } }
await wait(3000)

const airdrop = async (to, n) => {
  const sig = await rpc.requestAirdrop(to, lamports(n)).send()
  for (let i = 0; i < 30; i++) { await wait(500); const { value: [s] } = await rpc.getSignatureStatuses([sig]).send(); if (s?.confirmationStatus) return }
}
await airdrop(relayerAddr, 5n * SOL)

procs.push(spawn('node', [join(root, 'relayer/relayer.mjs')], { env: { ...process.env, RPC_URL: RPC, PROGRAM_ID: program, NETWORK: 'devnet', RELAYER_KEY: relayerKey }, stdio: ['ignore', 'inherit', 'inherit'] }))
for (let i = 0; ; i++) { try { await fetch(RELAY + '/health'); break } catch { if (i > 30) throw new Error('relayer did not start'); await wait(500) } }

const post = async (path, body) => { const r = await fetch(RELAY + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) } }
const get = async path => (await fetch(RELAY + path)).json()
const bal = async a => (await rpc.getBalance(a).send()).value
const b64 = u => Buffer.from(u).toString('base64')

const key = newKey(new Uint8Array(32).fill(42))
const { vault } = await vaultFor(program, key.publicKey)
const pk = encodeURIComponent(b64(key.publicKey))
console.log('health', await get('/health'))

let info = await get('/vault/' + pk)
console.log('vault before funding', info)
assert.equal(info.state, 'none')
const early = await post('/vault', { publicKey: b64(key.publicKey) })
console.log('make vault before funding →', early.status, early.error)
assert.equal(early.status, 400)

await airdrop(vault, 2n * SOL)
const relayerBefore = await bal(relayerAddr)
const made = await post('/vault', { publicKey: b64(key.publicKey) })
console.log('make vault →', made)
assert.ok(made.signature, made.error)
info = await get('/vault/' + pk)
console.log('vault after', info)
assert.equal(info.state, 'open')
console.log('relayer paid to make the vault:', Number(relayerBefore - (await bal(relayerAddr))) / 1e9, 'SOL')

const dest = (await generateKeyPairSigner()).address
const now = BigInt(Math.floor(Date.now() / 1000))
const order = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 0n, expires: now + 600n, kind: KIND.sendSol, destination: dest, amount: SOL / 4n, fee: 1_050_000n })
const signature = signOrder(order, key.secretKey)
const before = await bal(relayerAddr)
const sent = await post('/order', { order: b64(order), signature: b64(signature) })
console.log('send 0.25 SOL →', sent)
assert.ok(sent.signature, sent.error)
assert.equal(await bal(dest), SOL / 4n)
console.log('relayer earned on that order:', Number((await bal(relayerAddr)) - before), 'lamports (fee 20,000 minus the Solana fee)')

const replay = await post('/order', { order: b64(order), signature: b64(signature) })
console.log('same order again →', replay.status, replay.error)
assert.equal(replay.status, 400)

const tampered = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 1n, expires: now + 600n, destination: (await generateKeyPairSigner()).address, amount: SOL / 4n, fee: 1_050_000n })
const bad = await post('/order', { order: b64(tampered), signature: b64(signOrder(encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 1n, expires: now + 600n, destination: dest, amount: SOL / 4n, fee: 1_050_000n }), key.secretKey)) })
console.log('changed destination →', bad.status, bad.error)
assert.equal(bad.status, 400)

// the vault still holds about 1.75 SOL: more than a close may take (1 SOL plus rent), so it is refused
const bigClose = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 1n, expires: now + 600n, kind: KIND.closeVault, destination: dest, amount: 0n, fee: 1_050_000n })
const refusedClose = await post('/order', { order: b64(bigClose), signature: b64(signOrder(bigClose, key.secretKey)) })
console.log('close with 1.75 SOL inside →', refusedClose.status, refusedClose.error)
assert.equal(refusedClose.status, 400)
// so send 0.9 SOL out first, then close
const out = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 1n, expires: now + 600n, destination: dest, amount: 9n * SOL / 10n, fee: 1_050_000n })
assert.ok((await post('/order', { order: b64(out), signature: b64(signOrder(out, key.secretKey)) })).signature)
const close = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 2n, expires: now + 600n, kind: KIND.closeVault, destination: dest, amount: 0n, fee: 1_050_000n })
const closed = await post('/order', { order: b64(close), signature: b64(signOrder(close, key.secretKey)) })
console.log('close vault →', closed)
assert.ok(closed.signature, closed.error)
info = await get('/vault/' + pk)
console.log('vault after close', info, '· destination now holds', Number(await bal(dest)) / 1e9, 'SOL')
assert.equal(info.state, 'closed')
assert.equal(info.next, '3')
console.log('\nall end-to-end checks passed')
stop()
process.exit(0)
