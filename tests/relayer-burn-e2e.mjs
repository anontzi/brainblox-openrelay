// End to end on a local validator, with a burn token: a Token-2022 mint, a relayer that makes each vault's token
// account, orders that burn 690 tokens, and a close that sends the rest of the tokens back.
//   npm run build && node tests/relayer-burn-e2e.mjs     (needs solana-test-validator, solana-keygen and spl-token on PATH)
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createSolanaRpc, address, generateKeyPairSigner, lamports } from '@solana/kit'
import { newKey, vaultFor, encodeOrder, signOrder, tokenAccountFor, NETWORK, KIND } from '../sdk/order.mjs'

const root = new URL('..', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'openrelay-burn-'))
const SO = join(root, 'program/target/deploy/brainblox_openrelay.so')
const programKey = join(root, 'program/target/deploy/brainblox_openrelay-keypair.json')
const program = address(execFileSync('solana-keygen', ['pubkey', programKey]).toString().trim())
const relayerKey = join(dir, 'relayer.json')
execFileSync('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', relayerKey])
const relayerAddr = address(execFileSync('solana-keygen', ['pubkey', relayerKey]).toString().trim())

const RPC = 'http://127.0.0.1:8899', RELAY = 'http://127.0.0.1:8788', SOL = 1_000_000_000n, UNIT = 1_000_000n
const procs = []
const stop = () => procs.forEach(p => p.kill('SIGINT'))
process.on('exit', stop)
const wait = ms => new Promise(r => setTimeout(r, ms))
const config = join(dir, 'config.yml')
execFileSync('solana', ['config', 'set', '--url', RPC, '--keypair', relayerKey, '-C', config])
const cli = (cmd, args) => execFileSync(cmd, [...args, '-C', config]).toString()

procs.push(spawn('solana-test-validator', ['--reset', '--quiet', '--ledger', join(dir, 'ledger'), '--bpf-program', program, SO], { stdio: 'ignore' }))
const rpc = createSolanaRpc(RPC)
for (let i = 0; ; i++) { try { await rpc.getVersion().send(); break } catch { if (i > 60) throw new Error('validator did not start'); await wait(1000) } }
await wait(3000)
const airdrop = async (to, n) => {
  const sig = await rpc.requestAirdrop(to, lamports(n)).send()
  for (let i = 0; i < 30; i++) { await wait(500); const { value: [s] } = await rpc.getSignatureStatuses([sig]).send(); if (s?.confirmationStatus) return }
}
await airdrop(relayerAddr, 5n * SOL)

// A Token-2022 mint with 6 decimals, owned by the relayer key here only so the test can mint.
const mint = address(cli('spl-token', ['create-token', '--program-2022', '--decimals', '6']).match(/Address:\s+(\w+)/)[1])
console.log('test mint', mint)

procs.push(spawn('node', [join(root, 'relayer/relayer.mjs')], { env: { ...process.env, PORT: '8788', YARD_WATCH: '0', RPC_URL: RPC, PROGRAM_ID: program, NETWORK: 'devnet', RELAYER_KEY: relayerKey, BURN_MINT: mint }, stdio: ['ignore', 'inherit', 'inherit'] }))
for (let i = 0; ; i++) { try { await fetch(RELAY + '/health'); break } catch { if (i > 30) throw new Error('relayer did not start'); await wait(500) } }

const post = async (path, body) => { const r = await fetch(RELAY + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) } }
const get = async path => (await fetch(RELAY + path)).json()
const bal = async a => (await rpc.getBalance(a).send()).value
const tok = async a => { const { value } = await rpc.getTokenAccountBalance(a).send().catch(() => ({ value: null })); return value ? BigInt(value.amount) : null }
const supply = async () => BigInt((await rpc.getTokenSupply(mint).send()).value.amount)
const b64 = u => Buffer.from(u).toString('base64')

const health = await get('/health')
console.log('health', health)
assert.equal(health.burnMint, mint)

const key = newKey(new Uint8Array(32).fill(43))
const { vault } = await vaultFor(program, key.publicKey)
const pk = encodeURIComponent(b64(key.publicKey))
await airdrop(vault, SOL / 2n)
const made = await post('/vault', { publicKey: b64(key.publicKey) })
console.log('make vault →', made)
assert.ok(made.signature && made.tokenAccount, made.error)
assert.equal(made.tokenAccount, await tokenAccountFor(vault, mint))
let info = await get('/vault/' + pk)
assert.equal(info.state, 'open')
assert.equal(info.tokens, '0')

cli('spl-token', ['create-account', '--program-2022', mint])
cli('spl-token', ['mint', '--program-2022', mint, '1000000'])
cli('spl-token', ['transfer', '--program-2022', '--allow-non-system-account-recipient', mint, '6900', made.tokenAccount])
info = await get('/vault/' + pk)
console.log('vault with tokens', info.tokens)
assert.equal(info.tokens, String(6900n * UNIT))

const now = BigInt(Math.floor(Date.now() / 1000))
const dest = (await generateKeyPairSigner()).address
const ord = f => encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, expires: now + 600n, destination: dest, burnMint: mint, burn: 690n * UNIT, ...f })
const amount = SOL / 10n
const fee = 1_000_000n + amount * 25n / 10_000n
const before = await supply()
const send1 = ord({ number: 0n, kind: KIND.sendSol, amount, fee })
const r1 = await post('/order', { order: b64(send1), signature: b64(signOrder(send1, key.secretKey)) })
console.log('send 0.1 SOL, burn 690 →', r1)
assert.ok(r1.signature, r1.error)
assert.equal(await bal(dest), amount)
assert.equal(await supply(), before - 690n * UNIT)
assert.equal(await tok(made.tokenAccount), 6210n * UNIT)

const relayerBefore = await bal(relayerAddr)
const close = ord({ number: 1n, kind: KIND.closeVault, amount: 0n, fee: 1_000_000n })
const r2 = await post('/order', { order: b64(close), signature: b64(signOrder(close, key.secretKey)) })
console.log('close, burn 690, rest of the tokens back →', r2)
assert.ok(r2.signature, r2.error)
const destToken = await tokenAccountFor(dest, mint)
assert.equal(await tok(destToken), 5520n * UNIT)
assert.equal(await tok(made.tokenAccount), null, 'vault token account closed')
assert.equal(await supply(), before - 1380n * UNIT)
info = await get('/vault/' + pk)
assert.equal(info.state, 'closed')
console.log('relayer SOL change on the close (fee + token account rent − new token account − Solana fee):', Number((await bal(relayerAddr)) - relayerBefore) / 1e9)
console.log('\nall burn end-to-end checks passed')
stop()
process.exit(0)
