// Version 3 orders: USDC in the vault, sending USDC, swaps (SOL <-> USDC into the vault, SOL or USDC -> any token or
// SOL out to a destination) and a close that empties the USDC account. Run against the real program (devnet build)
// and the test swap program in LiteSVM, including routes and relayers that try to cheat.
// Build both first: npm run build && npm run build:test-swap
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports, getAddressEncoder, AccountRole,
} from '@solana/kit'
import {
  newKey, vaultFor, encodeOrder, signOrder, createVaultIxs, executeIx, nextOrderNumber, tokenAccountFor, burnPart, v3Part,
  NETWORK, KIND, INPUT, TOKENS, WSOL, TOKEN_PROGRAM,
} from '../sdk/order.mjs'
import { testRoute, devnetQuote } from '../sdk/route.mjs'

const SO = new URL('../program/target/deploy/brainblox_openrelay.so', import.meta.url).pathname
const SWAP_SO = new URL('../test-swap/target/deploy/test_swap.so', import.meta.url).pathname
const SOL = 1_000_000_000n
const UNIT = 1_000_000n
const ERR = { TooBig: 17, BadOrder: 16, BadSignature: 14, BadTokenAccounts: 18, NotEnoughTokens: 19, BadSwap: 20, TooLittleOut: 21 }
const { usdc: USDC, swapProgram: SWAP } = TOKENS.devnet
const enc = getAddressEncoder()
const TOKEN_RENT = 2_039_280n

let svm, program, payer, relayer, bblx, bonk

async function send(signer, ixs) {
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(signer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
    m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 4_000_000 }, m),
    m => appendTransactionMessageInstructions(ixs, m),
  )
  const res = svm.sendTransaction(await signTransactionMessageWithSigners(msg))
  svm.expireBlockhash()
  if (res instanceof FailedTransactionMetadata) {
    const logs = res.meta().logs().join('\n')
    const m = logs.match(/custom program error: 0x([0-9a-f]+)/)
    return { ok: false, code: m ? parseInt(m[1], 16) : null, logs }
  }
  return { ok: true, cu: res.computeUnitsConsumed(), logs: res.logs().join('\n') }
}

const balance = a => svm.getBalance(a) ?? 0n
const now = () => svm.getClock().unixTimestamp
const exists = a => (svm.getAccount(a)?.data?.length ?? 0) > 0
const tokens = a => { const d = svm.getAccount(a)?.data; return d && d.length ? new DataView(d.buffer, d.byteOffset).getBigUint64(64, true) : 0n }

function makeMint(mint, decimals = 6) {
  const d = new Uint8Array(82)
  new DataView(d.buffer).setBigUint64(36, 1_000_000_000_000n * UNIT, true)
  d[44] = decimals
  d[45] = 1
  svm.setAccount({ address: mint, lamports: lamports(SOL / 100n), data: d, programAddress: TOKEN_PROGRAM, executable: false, space: 82n })
}
function setTokens(account, mint, owner, amount) {
  const d = new Uint8Array(165)
  d.set(enc.encode(mint), 0)
  d.set(enc.encode(owner), 32)
  const v = new DataView(d.buffer)
  v.setBigUint64(64, amount, true)
  d[108] = 1
  let lam = TOKEN_RENT
  if (mint === WSOL) { v.setUint32(109, 1, true); v.setBigUint64(113, TOKEN_RENT, true); lam += amount }
  svm.setAccount({ address: account, lamports: lamports(lam), data: d, programAddress: TOKEN_PROGRAM, executable: false, space: 165n })
}

before(async () => {
  assert.ok(existsSync(SO), 'build the program first: npm run build')
  assert.ok(existsSync(SWAP_SO), 'build the test swap program first: npm run build:test-swap')
  svm = new LiteSVM()
  program = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(program, SO)
  svm.addProgramFromFile(SWAP, SWAP_SO)
  payer = await generateKeyPairSigner()
  relayer = await generateKeyPairSigner()
  svm.airdrop(payer.address, lamports(10n * SOL))
  svm.airdrop(relayer.address, lamports(10n * SOL))
  makeMint(WSOL, 9)
  makeMint(USDC)
  bblx = (await generateKeyPairSigner()).address
  bonk = (await generateKeyPairSigner()).address
  makeMint(bblx)
  makeMint(bonk, 5)
  // the test pool, holding plenty of everything
  const { pool } = await testRoute({ order: encodeOrder({ network: NETWORK.devnet, program, vault: program, number: 0n, expires: 0n, kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: program, amount: 1n, fee: 0n, minOut: 1n }), input: program, output: program })
  for (const m of [WSOL, USDC, bonk]) setTokens(await tokenAccountFor(pool, m, TOKEN_PROGRAM), m, pool, 1_000_000n * UNIT)
})

let seed = 60
async function vaultWith({ sol = SOL / 2n, usdc = 0n, burnTokens = 690n * UNIT } = {}) {
  const key = newKey(new Uint8Array(32).fill(seed++))
  const { vault, bump } = await vaultFor(program, key.publicKey)
  assert.ok((await send(payer, createVaultIxs({ program, payer, vault, bump, publicKey: key.publicKey }))).ok)
  svm.airdrop(vault, lamports(sol))
  const bblxAcc = await tokenAccountFor(vault, bblx, TOKEN_PROGRAM)
  setTokens(bblxAcc, bblx, vault, burnTokens)
  const usdcAcc = await tokenAccountFor(vault, USDC, TOKEN_PROGRAM)
  if (usdc !== null) setTokens(usdcAcc, USDC, vault, usdc)
  return { key, vault, bblxAcc, usdcAcc, wsolAcc: await tokenAccountFor(vault, WSOL, TOKEN_PROGRAM) }
}

const BURN = 69n * UNIT
const order = (v, f) => encodeOrder({ network: NETWORK.devnet, program, vault: v.vault, number: 0n, expires: now() + 600n, fee: 1_000_000n, burnMint: bblx, burn: BURN, amount: 0n, ...f })

/** Builds and sends an order the way a relayer does; `cheat` can change the route or the instruction first. */
async function run(v, o, { out, mode = 0, routeExtra = [], cheat, signature, vaultUsdc } = {}) {
  const b = await burnPart({ order: o, tokenProgram: TOKEN_PROGRAM, vaultTokens: tokens(v.bblxAcc), payer: relayer })
  let route = null
  if (o[101] === KIND.swap) {
    const pre = await v3Part({ order: o, payer: relayer, route: { accounts: [], data: new Uint8Array(1) } })
    route = (await testRoute({ order: o, input: pre.input, output: pre.output, out, mode, extra: routeExtra })).route
  }
  const p = await v3Part({ order: o, payer: relayer, route, vaultUsdc: vaultUsdc ?? tokens(v.usdcAcc) })
  const ix = executeIx({ program, relayer, vault: v.vault, destination: destOf(o), order: o, signature: signature || signOrder(o, v.key.secretKey), token: b.token, extra: p.extra, routeData: p.routeData })
  if (cheat) cheat(ix, p)
  return send(relayer, [...b.pre, ...p.pre, ix])
}
const destOf = o => {
  const { getAddressDecoder } = globalThis.__kit
  return getAddressDecoder().decode(o.subarray(102, 134))
}
globalThis.__kit = await import('@solana/kit')

test('swap SOL -> USDC into the vault: SOL out, at least the minimum in, 69 burned, wrapped SOL account gone', async () => {
  const v = await vaultWith({ usdc: 0n })
  const amount = SOL / 10n, minOut = 9n * UNIT
  const o = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount, minOut })
  const solBefore = balance(v.vault), relayerBefore = balance(relayer.address)
  const r = await run(v, o)
  assert.ok(r.ok, r.logs)
  console.log(`  # swap SOL -> USDC into the vault: ${r.cu} compute units`)
  assert.equal(tokens(v.usdcAcc), devnetQuote({ input: INPUT.sol, amount }))
  assert.equal(balance(v.vault), solBefore - amount - 1_000_000n)
  assert.equal(tokens(v.bblxAcc), 621n * UNIT)
  assert.ok(!exists(v.wsolAcc), 'the wrapped SOL account is closed')
  assert.ok(balance(relayer.address) >= relayerBefore + 1_000_000n - 20_000n, 'the relayer got its fee and the account rent back')
  assert.equal(nextOrderNumber(svm.getAccount(v.vault).data), 1n)
})

test('swap SOL -> any token straight to a destination, made in the same transaction', async () => {
  const v = await vaultWith()
  const dest = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: bonk, destination: dest, amount: SOL / 20n, minOut: 5n * UNIT })
  const r = await run(v, o, { out: 7n * UNIT })
  assert.ok(r.ok, r.logs)
  assert.equal(tokens(await tokenAccountFor(dest, bonk, TOKEN_PROGRAM)), 7n * UNIT)
})

test('swap USDC -> SOL to a destination pays the USDC fee to the relayer and the SOL to the destination', async () => {
  const v = await vaultWith({ usdc: 50n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const amount = 20n * UNIT, tokenFee = 20_000n
  const o = order(v, { kind: KIND.swap, input: INPUT.usdc, outMint: null, destination: dest, amount, minOut: SOL / 10n, tokenFee })
  const r = await run(v, o)
  assert.ok(r.ok, r.logs)
  console.log(`  # swap USDC -> SOL to a destination: ${r.cu} compute units`)
  assert.equal(balance(dest), devnetQuote({ input: INPUT.usdc, amount }))
  assert.equal(tokens(v.usdcAcc), 50n * UNIT - amount - tokenFee)
  assert.equal(tokens(await tokenAccountFor(relayer.address, USDC, TOKEN_PROGRAM)), tokenFee)
  assert.ok(!exists(v.wsolAcc))
})

test('swap USDC -> SOL into the vault', async () => {
  const v = await vaultWith({ usdc: 50n * UNIT })
  const before = balance(v.vault)
  const o = order(v, { kind: KIND.swap, input: INPUT.usdc, outMint: null, destination: v.vault, amount: 10n * UNIT, minOut: SOL / 20n })
  const r = await run(v, o)
  assert.ok(r.ok, r.logs)
  assert.equal(balance(v.vault), before + SOL / 10n - 1_000_000n)
  assert.equal(tokens(v.usdcAcc), 40n * UNIT)
})

test('send USDC, with its fee in USDC to the relayer', async () => {
  const v = await vaultWith({ usdc: 30n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.sendUsdc, input: INPUT.usdc, destination: dest, amount: 12n * UNIT, tokenFee: 12_000n })
  const r = await run(v, o)
  assert.ok(r.ok, r.logs)
  assert.equal(tokens(await tokenAccountFor(dest, USDC, TOKEN_PROGRAM)), 12n * UNIT)
  assert.equal(tokens(v.usdcAcc), 30n * UNIT - 12n * UNIT - 12_000n)
})

test('a version 3 close empties USDC, $BBLX and SOL into the destination and closes every account', async () => {
  const v = await vaultWith({ usdc: 25n * UNIT, burnTokens: 300n * UNIT })
  setTokens(v.wsolAcc, WSOL, v.vault, SOL / 100n) // someone wrapped SOL in the vault: it comes back as SOL
  const dest = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.closeVault, destination: dest })
  const r = await run(v, o)
  assert.ok(r.ok, r.logs)
  console.log(`  # version 3 close: ${r.cu} compute units`)
  assert.equal(tokens(await tokenAccountFor(dest, USDC, TOKEN_PROGRAM)), 25n * UNIT)
  assert.equal(tokens(await tokenAccountFor(dest, bblx, TOKEN_PROGRAM)), 231n * UNIT)
  assert.ok(!exists(v.usdcAcc) && !exists(v.bblxAcc) && !exists(v.wsolAcc))
  assert.ok(balance(dest) > SOL / 2n, 'the SOL, rent and wrapped SOL went to the destination')
  assert.equal(svm.getAccount(v.vault).data.length, 16)
})

test('a version 3 close of a vault with no USDC account still works', async () => {
  const v = await vaultWith({ usdc: null, burnTokens: 69n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const r = await run(v, order(v, { kind: KIND.closeVault, destination: dest }))
  assert.ok(r.ok, r.logs)
  assert.equal(svm.getAccount(v.vault).data.length, 16)
})

test('a close cannot leave the USDC behind: another account in the vault USDC account\'s place is refused', async () => {
  const v = await vaultWith({ usdc: 25n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const decoy = (await generateKeyPairSigner()).address
  const r = await run(v, order(v, { kind: KIND.closeVault, destination: dest }), { cheat: (ix, p) => { ix.accounts[ix.accounts.length - 4] = { address: decoy, role: AccountRole.WRITABLE } } })
  assert.equal(r.code, ERR.BadTokenAccounts)
  assert.equal(tokens(v.usdcAcc), 25n * UNIT)
})

test('a route that gives less than the signed minimum is refused, and nothing moves', async () => {
  const v = await vaultWith({ usdc: 0n })
  const before = balance(v.vault)
  const o = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount: SOL / 10n, minOut: 10n * UNIT })
  const r = await run(v, o, { out: 10n * UNIT - 1n })
  assert.equal(r.code, ERR.TooLittleOut)
  assert.equal(balance(v.vault), before)
  assert.equal(nextOrderNumber(svm.getAccount(v.vault).data), 0n)
})

test('a route that takes more than the amount from the vault is refused', async () => {
  const v = await vaultWith({ usdc: 50n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.swap, input: INPUT.usdc, outMint: null, destination: dest, amount: 10n * UNIT, minOut: SOL / 20n })
  const r = await run(v, o, { cheat: (ix, p) => { const d = ix.data; new DataView(d.buffer, d.byteOffset).setBigUint64(d.length - 17, 30n * UNIT, true) } })
  assert.equal(r.code, ERR.BadSwap)
  assert.equal(tokens(v.usdcAcc), 50n * UNIT)
})

test('a route that takes from another token account of the vault (its $BBLX) is refused, and nothing moves', async () => {
  const v = await vaultWith({ usdc: 0n })
  const o = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount: SOL / 10n, minOut: UNIT })
  const r = await run(v, o, { mode: 2, routeExtra: [{ address: v.bblxAcc, role: AccountRole.WRITABLE }] })
  assert.ok(!r.ok)
  assert.equal(tokens(v.bblxAcc), 690n * UNIT)
})

test('a route may pass through another vault token account (like Jupiter\'s hops) when it comes out unchanged', async () => {
  const v = await vaultWith({ usdc: 7n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: dest, amount: SOL / 20n, minOut: 4n * UNIT })
  const r = await run(v, o, { mode: 3, routeExtra: [{ address: v.usdcAcc, role: AccountRole.WRITABLE }] })
  assert.ok(r.ok, r.logs)
  assert.equal(tokens(await tokenAccountFor(dest, USDC, TOKEN_PROGRAM)), 5n * UNIT)
  assert.equal(tokens(v.usdcAcc), 7n * UNIT)
})

test('a route that leaves less in a vault token account it passes through is refused', async () => {
  const v = await vaultWith({ usdc: 7n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: dest, amount: SOL / 20n, minOut: 4n * UNIT })
  // the destination is also paid out of the vault's own USDC the route passes through
  const r = await run(v, o, { mode: 4, out: 5n * UNIT, routeExtra: [{ address: v.usdcAcc, role: AccountRole.WRITABLE }] })
  assert.ok(!r.ok)
  assert.equal(tokens(v.usdcAcc), 7n * UNIT)
})

test('a route that leaves a delegate on the vault\'s account is refused', async () => {
  const v = await vaultWith({ usdc: 50n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.swap, input: INPUT.usdc, outMint: null, destination: dest, amount: 10n * UNIT, minOut: SOL / 20n })
  const r = await run(v, o, { mode: 1 })
  assert.equal(r.code, ERR.BadSwap)
})

test('a swap through any program other than the built-in swap program is refused', async () => {
  const v = await vaultWith({ usdc: 0n })
  const fake = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount: SOL / 10n, minOut: UNIT })
  const r = await run(v, o, { cheat: ix => { const i = ix.accounts.findIndex(a => a.address === SWAP); ix.accounts[i] = { address: fake, role: AccountRole.READONLY } } })
  assert.ok(!r.ok)
  assert.equal(balance(fake), 0n)
})

test('the output must be the destination\'s own token account', async () => {
  const v = await vaultWith()
  const dest = (await generateKeyPairSigner()).address
  const thief = await generateKeyPairSigner()
  const thiefAcc = await tokenAccountFor(thief.address, bonk, TOKEN_PROGRAM)
  setTokens(thiefAcc, bonk, thief.address, 0n)
  const o = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: bonk, destination: dest, amount: SOL / 20n, minOut: UNIT })
  const r = await run(v, o, { cheat: (ix, p) => { for (const a of ix.accounts) if (a.address === p.output) a.address = thiefAcc } })
  assert.ok(!r.ok)
  assert.equal(tokens(thiefAcc), 0n)
})

test('limits: more than 100 USDC or 1 SOL in one order is refused', async () => {
  const v = await vaultWith({ sol: 2n * SOL, usdc: 500n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const big = order(v, { kind: KIND.sendUsdc, input: INPUT.usdc, destination: dest, amount: 100n * UNIT, tokenFee: 1n })
  assert.equal((await run(v, big)).code, ERR.TooBig)
  const bigSol = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount: SOL, minOut: UNIT })
  assert.equal((await run(v, bigSol)).code, ERR.TooBig)
  const ok = order(v, { kind: KIND.sendUsdc, input: INPUT.usdc, destination: dest, amount: 99n * UNIT, tokenFee: UNIT })
  assert.ok((await run(v, ok)).ok)
})

test('a relayer cannot change the token, the minimum or the destination of a swap (all signed)', async () => {
  const v = await vaultWith({ usdc: 0n })
  const signed = order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount: SOL / 10n, minOut: 9n * UNIT })
  const sig = signOrder(signed, v.key.secretKey)
  for (const changed of [order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount: SOL / 10n, minOut: 1n }), order(v, { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount: SOL / 5n, minOut: 9n * UNIT })]) {
    assert.equal((await run(v, changed, { signature: sig })).code, ERR.BadSignature)
  }
})

test('orders that make no sense are refused: other tokens into the vault, no minimum, USDC for USDC', async () => {
  const v = await vaultWith({ usdc: 50n * UNIT })
  const dest = (await generateKeyPairSigner()).address
  const bad = [
    { kind: KIND.swap, input: INPUT.sol, outMint: bonk, destination: v.vault, amount: SOL / 10n, minOut: 1n },
    { kind: KIND.swap, input: INPUT.sol, outMint: USDC, destination: v.vault, amount: SOL / 10n, minOut: 0n },
    { kind: KIND.swap, input: INPUT.usdc, outMint: USDC, destination: dest, amount: UNIT, minOut: 1n },
    { kind: KIND.swap, input: INPUT.sol, outMint: null, destination: dest, amount: SOL / 10n, minOut: 1n },
    { kind: KIND.sendUsdc, input: INPUT.sol, destination: dest, amount: UNIT },
    { kind: KIND.sendSol, destination: dest, amount: SOL / 10n, tokenFee: 5n },
  ]
  for (const f of bad) {
    const o = order(v, f)
    const ix = executeIx({ program, relayer, vault: v.vault, destination: destOf(o), order: o, signature: signOrder(o, v.key.secretKey), routeData: f.kind === KIND.swap ? new Uint8Array(1) : null })
    assert.equal((await send(relayer, [ix])).code, ERR.BadOrder, JSON.stringify(f, (_, x) => typeof x === 'bigint' ? String(x) : x))
  }
})

test('version 3 send SOL still works', async () => {
  const v = await vaultWith()
  const dest = (await generateKeyPairSigner()).address
  const o = order(v, { kind: KIND.sendSol, destination: dest, amount: SOL / 10n })
  const r = await run(v, o)
  assert.ok(r.ok, r.logs)
  assert.equal(balance(dest), SOL / 10n)
})

test('a route through Pump gets the buyer volume account made first, paid by the runner', async () => {
  const { buyerAccountIxs, PUMP_PROGRAMS } = await import('../sdk/route.mjs')
  const { getProgramDerivedAddress, getAddressEncoder, address, AccountRole } = await import('@solana/kit')
  const vault = address('AZGztjvNdG2PdAy1EZETeAE72oSCVtwdDvt2DqyoJfXD'), payer = address('RDAshmZRUEugFhRBygPwg6EsmAVHK6MdFiaMg4YSQqD')
  const [volume] = await getProgramDerivedAddress({ programAddress: PUMP_PROGRAMS[0], seeds: [new TextEncoder().encode('user_volume_accumulator'), getAddressEncoder().encode(vault)] })
  assert.equal(volume, 'BJaRbKPgUxmP5Drp9cnQwFyC1xqMV3nGJUy5Mp5rrZPh') // the account mainnet's PumpSwap route asked for
  const route = { accounts: [{ address: PUMP_PROGRAMS[0], role: AccountRole.READONLY }, { address: volume, role: AccountRole.WRITABLE }], data: new Uint8Array(1) }
  const ixs = await buyerAccountIxs({ route, buyer: vault, payer, exists: async () => false })
  assert.equal(ixs.length, 1)
  assert.equal(ixs[0].programAddress, PUMP_PROGRAMS[0])
  assert.deepEqual([...ixs[0].data], [94, 6, 202, 115, 255, 96, 232, 183])
  assert.equal(ixs[0].accounts[0].address, payer); assert.equal(ixs[0].accounts[0].role, AccountRole.WRITABLE_SIGNER)
  assert.equal(ixs[0].accounts[1].address, vault); assert.equal(ixs[0].accounts[1].role, AccountRole.READONLY)
  assert.equal(ixs[0].accounts[2].address, volume)
  assert.equal((await buyerAccountIxs({ route, buyer: vault, payer, exists: async () => true })).length, 0)
  assert.equal((await buyerAccountIxs({ route: { accounts: [], data: new Uint8Array(1) }, buyer: vault, payer, exists: async () => false })).length, 0)
})

test("a route that wants the vault's own account for the token bought gets it made first, empty", async () => {
  const { buyerAccountIxs } = await import('../sdk/route.mjs')
  const { tokenAccountFor, TOKEN_PROGRAM } = await import('../sdk/order.mjs')
  const { address, AccountRole } = await import('@solana/kit')
  const vault = address('AZGztjvNdG2PdAy1EZETeAE72oSCVtwdDvt2DqyoJfXD'), payer = address('RDAshmZRUEugFhRBygPwg6EsmAVHK6MdFiaMg4YSQqD')
  const ray = address('4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R')
  const own = await tokenAccountFor(vault, ray, TOKEN_PROGRAM)
  assert.equal(own, 'Ak2XjVbaTwLTJGHuZgBJHSm9z45MK8NhHG63153yxydB') // the account mainnet's Jupiter route for RAY asked for
  const route = { accounts: [{ address: own, role: AccountRole.WRITABLE }], data: new Uint8Array(1) }
  const ixs = await buyerAccountIxs({ route, buyer: vault, payer, outMint: ray, outTokenProgram: TOKEN_PROGRAM, exists: async () => false })
  assert.equal(ixs.length, 1)
  assert.deepEqual([...ixs[0].data], [1]) // create idempotent
  assert.equal(ixs[0].accounts[1].address, own); assert.equal(ixs[0].accounts[2].address, vault)
  assert.equal((await buyerAccountIxs({ route, buyer: vault, payer, outMint: ray, exists: async () => true })).length, 0)
})
