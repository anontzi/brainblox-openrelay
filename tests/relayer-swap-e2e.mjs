// End to end on a local validator, version 3: the relayer makes a vault with its $BBLX-style burn token account and
// its USDC account, then runs a swap SOL -> USDC into the vault, a swap USDC -> SOL to a destination, a USDC send and a
// close that empties everything. The swaps go through the test swap program (what the devnet build accepts).
//   npm run build && npm run build:test-swap && node tests/relayer-swap-e2e.mjs
//   (needs solana-test-validator, solana-keygen and spl-token on PATH)
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createSolanaRpc, address, lamports, getAddressEncoder } from '@solana/kit'
import { newKey, vaultFor, encodeOrder, signOrder, tokenAccountFor, NETWORK, KIND, INPUT, TOKENS, WSOL, TOKEN_PROGRAM } from '../sdk/order.mjs'
import { testRoute, devnetQuote } from '../sdk/route.mjs'

const root = new URL('..', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'openrelay-swap-'))
const SO = join(root, 'program/target/deploy/brainblox_openrelay.so')
const SWAP_SO = join(root, 'test-swap/target/deploy/test_swap.so')
const program = address(execFileSync('solana-keygen', ['pubkey', join(root, 'program/target/deploy/brainblox_openrelay-keypair.json')]).toString().trim())
const { usdc: USDC, swapProgram: SWAP } = TOKENS.devnet
const relayerKey = join(dir, 'relayer.json')
execFileSync('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', relayerKey])
const relayerAddr = address(execFileSync('solana-keygen', ['pubkey', relayerKey]).toString().trim())

const RPC = 'http://127.0.0.1:8899', RELAY = 'http://127.0.0.1:8789', SOL = 1_000_000_000n, UNIT = 1_000_000n
const procs = []
process.on('exit', () => procs.forEach(p => p.kill('SIGINT')))
const wait = ms => new Promise(r => setTimeout(r, ms))
const config = join(dir, 'config.yml')
execFileSync('solana', ['config', 'set', '--url', RPC, '--keypair', relayerKey, '-C', config])
const cli = (cmd, args) => execFileSync(cmd, [...args, '-C', config]).toString()
const enc = getAddressEncoder()

// The test USDC mint lives at the address built into the devnet program; the relayer key may mint it (test only).
const accountFile = (name, owner, data, lam) => {
  const f = join(dir, name + '.json')
  writeFileSync(f, JSON.stringify({ pubkey: name, account: { lamports: Number(lam), data: [Buffer.from(data).toString('base64'), 'base64'], owner, executable: false, rentEpoch: 0, space: data.length } }))
  return f
}
const mint = new Uint8Array(82)
new DataView(mint.buffer).setUint32(0, 1, true)
mint.set(enc.encode(relayerAddr), 4)
new DataView(mint.buffer).setBigUint64(36, 10_000_000n * UNIT, true)
mint[44] = 6
mint[45] = 1
// The test pool, already holding USDC and wrapped SOL.
const placeholder = encodeOrder({ network: NETWORK.devnet, program, vault: program, number: 0n, expires: 0n, kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: program, amount: 1n, fee: 0n, minOut: 1n })
const { pool } = await testRoute({ order: placeholder, input: program, output: program })
const tokenAcc = (m, owner, amount, native) => {
  const d = new Uint8Array(165)
  d.set(enc.encode(m), 0)
  d.set(enc.encode(owner), 32)
  const v = new DataView(d.buffer)
  v.setBigUint64(64, amount, true)
  d[108] = 1
  if (native) { v.setUint32(109, 1, true); v.setBigUint64(113, 2_039_280n, true) }
  return d
}
const files = [
  ['--account', USDC, accountFile(USDC, TOKEN_PROGRAM, mint, 1_461_600n)],
  ['--account', await tokenAccountFor(pool, USDC, TOKEN_PROGRAM), accountFile('poolusdc', TOKEN_PROGRAM, tokenAcc(USDC, pool, 10_000_000n * UNIT), 2_039_280n)],
  ['--account', await tokenAccountFor(pool, WSOL, TOKEN_PROGRAM), accountFile('poolwsol', TOKEN_PROGRAM, tokenAcc(WSOL, pool, 100n * SOL, true), 2_039_280n + 100n * SOL)],
].flat()

procs.push(spawn('solana-test-validator', ['--reset', '--quiet', '--ledger', join(dir, 'ledger'), '--bpf-program', program, SO, '--bpf-program', SWAP, SWAP_SO, ...files], { stdio: 'ignore' }))
const rpc = createSolanaRpc(RPC)
for (let i = 0; ; i++) { try { await rpc.getVersion().send(); break } catch { if (i > 60) throw new Error('validator did not start'); await wait(1000) } }
await wait(3000)
const airdrop = async (to, n) => {
  const sig = await rpc.requestAirdrop(to, lamports(n)).send()
  for (let i = 0; i < 30; i++) { await wait(500); const { value: [s] } = await rpc.getSignatureStatuses([sig]).send(); if (s?.confirmationStatus) return }
}
await airdrop(relayerAddr, 5n * SOL)
const burnMint = address(cli('spl-token', ['create-token', '--decimals', '6']).match(/Address:\s+(\w+)/)[1])

procs.push(spawn('node', [join(root, 'relayer/relayer.mjs')], { env: { ...process.env, PORT: '8789', YARD_WATCH: '0', RPC_URL: RPC, PROGRAM_ID: program, NETWORK: 'devnet', RELAYER_KEY: relayerKey, BURN_MINT: burnMint, SWAPS: '1' }, stdio: ['ignore', 'inherit', 'inherit'] }))
for (let i = 0; ; i++) { try { await fetch(RELAY + '/health'); break } catch { if (i > 30) throw new Error('relayer did not start'); await wait(500) } }

const post = async (path, body) => { const r = await fetch(RELAY + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) } }
const get = async path => (await fetch(RELAY + path)).json()
const bal = async a => (await rpc.getBalance(a).send()).value
const tok = async a => { const { value } = await rpc.getTokenAccountBalance(a).send().catch(() => ({ value: null })); return value ? BigInt(value.amount) : null }
const b64 = u => Buffer.from(u).toString('base64')

const health = await get('/health')
assert.equal(health.swaps, true)
assert.equal(health.usdc, USDC)
// the RPC pass-through for pages: reads go through, other methods are refused, the quote is mainnet only
const pass = await post('/rpc', { jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [USDC, { encoding: 'base64' }] })
assert.ok(pass.result?.value?.owner, JSON.stringify(pass))
assert.equal((await post('/rpc', { jsonrpc: '2.0', id: 1, method: 'requestAirdrop', params: [USDC, 1] })).status, 400)
assert.equal((await post('/rpc', [{ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [USDC] }])).status, 400)
assert.match((await get('/quote?amount=1')).error, /mainnet/)
console.log('  ✓ RPC pass-through: reads pass, other methods and batches refused')

const key = newKey(new Uint8Array(32).fill(77))
const { vault } = await vaultFor(program, key.publicKey)
const pk = encodeURIComponent(b64(key.publicKey))
await airdrop(vault, SOL / 2n)
const made = await post('/vault', { publicKey: b64(key.publicKey) })
assert.ok(made.signature && made.usdcAccount, made.error)
let info = await get('/vault/' + pk)
assert.equal(info.usdc, '0')
assert.equal(info.tokens, '0')
console.log('vault', vault, 'USDC account', info.usdcAccount)

// 690 burn tokens into the vault, sent to the vault address like any wallet does
cli('spl-token', ['create-account', burnMint])
cli('spl-token', ['mint', burnMint, '1000'])
cli('spl-token', ['transfer', burnMint, '690', vault, '--allow-non-system-account-recipient'])
info = await get('/vault/' + pk)
assert.equal(info.tokens, String(690n * UNIT))

const now = BigInt(Math.floor(Date.now() / 1000))
const destKey = join(dir, 'dest.json')
execFileSync('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', destKey])
const dest = address(execFileSync('solana-keygen', ['pubkey', destKey]).toString().trim())
await airdrop(dest, SOL / 100n)
let n = 0n
const run = async (f, label) => {
  const o = encodeOrder({ network: NETWORK.devnet, program, vault, number: n, expires: now + 600n, fee: 1_000_000n, burnMint, burn: 69n * UNIT, amount: 0n, ...f })
  const r = await post('/order', { order: b64(o), signature: b64(signOrder(o, key.secretKey)) })
  console.log(label, '→', r.error || r.signature, r.units ? `(${r.units} CU)` : '')
  assert.ok(r.signature, r.error)
  n++
}

// 1. swap 0.1 SOL -> USDC into the vault
const expect1 = devnetQuote({ input: INPUT.sol, amount: SOL / 10n })
await run({ kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: vault, amount: SOL / 10n, minOut: expect1 * 99n / 100n }, 'swap SOL -> USDC into the vault')
info = await get('/vault/' + pk)
assert.equal(info.usdc, String(expect1))

// 2. a minimum the price cannot meet: refused, the order number is not used
const o = encodeOrder({ network: NETWORK.devnet, program, vault, number: n, expires: now + 600n, fee: 1_000_000n, burnMint, burn: 69n * UNIT, kind: KIND.swap, input: INPUT.usdc, destination: dest, amount: UNIT, minOut: SOL })
const refused = await post('/order', { order: b64(o), signature: b64(signOrder(o, key.secretKey)) })
console.log('too high a minimum →', refused.error)
assert.match(refused.error, /price moved/)

// 3. swap 3 USDC -> SOL to the destination, with a USDC fee
const destBefore = await bal(dest)
await run({ kind: KIND.swap, input: INPUT.usdc, destination: dest, amount: 3n * UNIT, minOut: SOL / 40n, tokenFee: 3_000n }, 'swap USDC -> SOL to a destination')
assert.equal(await bal(dest) - destBefore, devnetQuote({ input: INPUT.usdc, amount: 3n * UNIT }))

// 4. send 2 USDC
await run({ kind: KIND.sendUsdc, input: INPUT.usdc, destination: dest, amount: 2n * UNIT, tokenFee: 2_000n }, 'send USDC')
assert.equal(await tok(await tokenAccountFor(dest, USDC, TOKEN_PROGRAM)), 2n * UNIT)

// 5. close: USDC, burn tokens and SOL back to the destination
info = await get('/vault/' + pk)
const usdcLeft = BigInt(info.usdc)
await run({ kind: KIND.closeVault, destination: dest }, 'close')
info = await get('/vault/' + pk)
assert.equal(info.state, 'closed')
assert.equal(await tok(await tokenAccountFor(dest, USDC, TOKEN_PROGRAM)), 2n * UNIT + usdcLeft)
assert.equal(await tok(await tokenAccountFor(dest, burnMint, TOKEN_PROGRAM)), (690n - 4n * 69n) * UNIT)
console.log('\nPASSED: vault with USDC account, swap into the vault, a refused minimum, swap out, USDC send, close, all through the relayer.')
process.exit(0)
