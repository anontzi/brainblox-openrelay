// Orders that burn a token from the vault's token account, run against the real program in LiteSVM.
// Build the program first: npm run build
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports, getAddressEncoder,
} from '@solana/kit'
import {
  newKey, vaultFor, encodeOrder, signOrder, createVaultIxs, executeIx, nextOrderNumber, tokenAccountFor, createTokenAccountIx,
  NETWORK, KIND, TOKEN_PROGRAM, TOKEN_2022_PROGRAM,
} from '../sdk/order.mjs'

const SO = new URL('../program/target/deploy/brainblox_openrelay.so', import.meta.url).pathname
const SOL = 1_000_000_000n
const UNIT = 1_000_000n // 6 decimals
const ERR = { BadSignature: 14, BadOrder: 16, BadTokenAccounts: 18, NotEnoughTokens: 19 }
const enc = getAddressEncoder()

let svm, program, payer, relayer

async function send(signer, ixs) {
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(signer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
    m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 2_000_000 }, m),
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
const tokens = a => { const d = svm.getAccount(a)?.data; return d ? new DataView(d.buffer, d.byteOffset).getBigUint64(64, true) : null }
const supply = m => new DataView(svm.getAccount(m).data.buffer, svm.getAccount(m).data.byteOffset).getBigUint64(36, true)

/** A mint with 6 decimals, written straight into LiteSVM. */
function makeMint(mint, tokenProgram, total) {
  const d = new Uint8Array(82)
  const v = new DataView(d.buffer)
  v.setBigUint64(36, total, true)
  d[44] = 6
  d[45] = 1
  svm.setAccount({ address: mint, lamports: lamports(SOL / 100n), data: d, programAddress: tokenProgram, executable: false, space: 82n })
}
/** A token account holding `amount`, written straight into LiteSVM. */
function setTokens(account, mint, owner, amount, tokenProgram) {
  const d = new Uint8Array(165)
  d.set(enc.encode(mint), 0)
  d.set(enc.encode(owner), 32)
  new DataView(d.buffer).setBigUint64(64, amount, true)
  d[108] = 1
  svm.setAccount({ address: account, lamports: lamports(2_039_280n), data: d, programAddress: tokenProgram, executable: false, space: 165n })
}

async function setup(tokenProgram, seed, held) {
  const key = newKey(new Uint8Array(32).fill(seed))
  const { vault, bump } = await vaultFor(program, key.publicKey)
  assert.ok((await send(payer, createVaultIxs({ program, payer, vault, bump, publicKey: key.publicKey }))).ok)
  svm.airdrop(vault, lamports(SOL / 2n))
  const mint = (await generateKeyPairSigner()).address
  makeMint(mint, tokenProgram, 1_000_000_000n * UNIT)
  const vaultToken = await tokenAccountFor(vault, mint, tokenProgram)
  setTokens(vaultToken, mint, vault, held, tokenProgram)
  return { key, vault, mint, vaultToken, tokenProgram }
}
before(async () => {
  assert.ok(existsSync(SO), 'build the program first: npm run build')
  svm = new LiteSVM()
  program = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(program, SO)
  payer = await generateKeyPairSigner()
  relayer = await generateKeyPairSigner()
  svm.airdrop(payer.address, lamports(10n * SOL))
  svm.airdrop(relayer.address, lamports(10n * SOL))
})

const orderFor = (v, f = {}) => encodeOrder({ version: 2, network: NETWORK.devnet, program, vault: v.vault, number: 0n, expires: now() + 600n, kind: KIND.sendSol, amount: SOL / 10n, fee: 1_000_000n, burnMint: v.mint, burn: 690n * UNIT, ...f })
const tokenOf = (v, extra = {}) => ({ vaultToken: v.vaultToken, mint: v.mint, tokenProgram: v.tokenProgram, ...extra })

for (const [name, tp] of [['Token-2022', TOKEN_2022_PROGRAM], ['Token', TOKEN_PROGRAM]]) {
  test(`${name}: a send order burns 690 tokens from the vault and the supply goes down`, async () => {
    const v = await setup(tp, tp === TOKEN_PROGRAM ? 21 : 22, 6900n * UNIT)
    const dest = (await generateKeyPairSigner()).address
    const o = orderFor(v, { destination: dest })
    const before = supply(v.mint)
    const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, v.key.secretKey), token: tokenOf(v) })])
    assert.ok(r.ok, r.logs)
    console.log(`  # ${name} send with burn: ${r.cu} compute units`)
    assert.equal(tokens(v.vaultToken), 6210n * UNIT)
    assert.equal(supply(v.mint), before - 690n * UNIT)
    assert.equal(balance(dest), SOL / 10n)
  })
}

test('a relayer that leaves the token accounts out cannot skip the burn', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 23, 6900n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const o = orderFor(v, { destination: dest })
  const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, v.key.secretKey) })])
  assert.equal(r.code, ERR.BadTokenAccounts)
  assert.equal(balance(dest), 0n)
})

test('a relayer that lowers or removes the burn is refused (the burn is signed)', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 24, 6900n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const sig = signOrder(orderFor(v, { destination: dest }), v.key.secretKey)
  for (const changed of [orderFor(v, { destination: dest, burn: 1n }), orderFor(v, { destination: dest, burn: 0n, burnMint: null })]) {
    const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: changed, signature: sig, token: tokenOf(v) })])
    assert.equal(r.code, ERR.BadSignature)
  }
})

test('another mint, another token account or a fake token program is refused', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 25, 6900n * UNIT)
  const other = await setup(TOKEN_2022_PROGRAM, 26, 6900n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const o = orderFor(v, { destination: dest })
  const sig = signOrder(o, v.key.secretKey)
  const fake = (await generateKeyPairSigner()).address
  for (const token of [tokenOf(v, { mint: other.mint }), tokenOf(v, { vaultToken: other.vaultToken }), tokenOf(v, { tokenProgram: fake })]) {
    const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: sig, token })])
    assert.ok(!r.ok)
    if (r.code !== null) assert.equal(r.code, ERR.BadTokenAccounts)
  }
  assert.equal(tokens(v.vaultToken), 6900n * UNIT)
})

test('an order is refused when the vault holds fewer tokens than the burn', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 27, 689n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const o = orderFor(v, { destination: dest })
  const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, v.key.secretKey), token: tokenOf(v) })])
  assert.equal(r.code, ERR.NotEnoughTokens)
  assert.equal(balance(dest), 0n)
})

test('a burn amount with no mint, or a mint with no amount, is a bad order', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 28, 6900n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const o = orderFor(v, { destination: dest })
  o.fill(0, 190, 198) // the mint stays, the amount is 0
  const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, v.key.secretKey), token: tokenOf(v) })])
  assert.equal(r.code, ERR.BadOrder)
})

test('a close burns 690, sends the rest of the tokens to the destination, and the vault token account is gone', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 29, 6900n * UNIT)
  const dest = await generateKeyPairSigner()
  const destToken = await tokenAccountFor(dest.address, v.mint)
  const o = orderFor(v, { destination: dest.address, kind: KIND.closeVault, amount: 0n })
  const before = supply(v.mint)
  const relayerBefore = balance(relayer.address)
  const r = await send(relayer, [
    createTokenAccountIx({ payer: relayer, owner: dest.address, mint: v.mint, account: destToken }),
    executeIx({ program, relayer, vault: v.vault, destination: dest.address, order: o, signature: signOrder(o, v.key.secretKey), token: tokenOf(v, { destinationToken: destToken }) }),
  ])
  assert.ok(r.ok, r.logs)
  console.log(`  # close with burn and token return: ${r.cu} compute units`)
  assert.equal(tokens(destToken), 6210n * UNIT)
  assert.equal(supply(v.mint), before - 690n * UNIT)
  assert.equal(svm.getAccount(v.vaultToken)?.data?.length ?? 0, 0, 'vault token account closed')
  assert.ok(balance(dest.address) > SOL / 3n, 'the SOL went to the destination')
  assert.equal(svm.getAccount(v.vault).data.length, 16)
  assert.ok(balance(relayer.address) > relayerBefore - 10_000n, 'the token account rent paid for the destination token account')
})

test('a close with tokens left needs the destination\'s own token account, not anyone else\'s', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 30, 6900n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const thief = (await generateKeyPairSigner()).address
  const thiefToken = await tokenAccountFor(thief, v.mint)
  setTokens(thiefToken, v.mint, thief, 0n, TOKEN_2022_PROGRAM)
  const o = orderFor(v, { destination: dest, kind: KIND.closeVault, amount: 0n })
  const sig = signOrder(o, v.key.secretKey)
  const none = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: sig, token: tokenOf(v) })])
  assert.equal(none.code, ERR.BadTokenAccounts)
  const stolen = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: sig, token: tokenOf(v, { destinationToken: thiefToken }) })])
  assert.equal(stolen.code, ERR.BadTokenAccounts)
  assert.equal(tokens(thiefToken), 0n)
  assert.equal(nextOrderNumber(svm.getAccount(v.vault).data), 0n)
})

test('a close of a vault holding exactly the burn needs no destination token account', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 31, 690n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const o = orderFor(v, { destination: dest, kind: KIND.closeVault, amount: 0n })
  const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, v.key.secretKey), token: tokenOf(v) })])
  assert.ok(r.ok, r.logs)
  assert.equal(svm.getAccount(v.vaultToken)?.data?.length ?? 0, 0)
})

test('orders without a burn still work as before', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 32, 0n)
  const dest = (await generateKeyPairSigner()).address
  const o = orderFor(v, { destination: dest, burn: 0n, burnMint: null })
  const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, v.key.secretKey) })])
  assert.ok(r.ok, r.logs)
  assert.equal(balance(dest), SOL / 10n)
})

test('a platform fee goes to the address in the order, together with the burn', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 33, 6900n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const platform = (await generateKeyPairSigner()).address
  svm.airdrop(platform, lamports(SOL / 100n)) // a wallet that already holds SOL, like any real platform wallet
  const o = orderFor(v, { destination: dest, platform, platformFee: 100_000n })
  const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, v.key.secretKey), token: tokenOf(v) })])
  assert.ok(r.ok, r.logs)
  assert.equal(balance(platform), SOL / 100n + 100_000n)
  assert.equal(balance(dest), SOL / 10n)
  assert.equal(tokens(v.vaultToken), 6210n * UNIT)
})

test('a relayer cannot redirect, drop or change the platform fee', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 34, 6900n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const platform = (await generateKeyPairSigner()).address
  const thief = (await generateKeyPairSigner()).address
  const o = orderFor(v, { destination: dest, platform, platformFee: 100_000n })
  const sig = signOrder(o, v.key.secretKey)
  // another account in the platform's place
  const ix = executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: sig, token: tokenOf(v) })
  ix.accounts[3] = { ...ix.accounts[3], address: thief }
  assert.equal((await send(relayer, [ix])).code, 11)
  // no platform fee in the order it signed
  const dropped = orderFor(v, { destination: dest })
  assert.equal((await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: dropped, signature: sig, token: tokenOf(v) })])).code, ERR.BadSignature)
  const changed = orderFor(v, { destination: dest, platform: thief, platformFee: 100_000n })
  assert.equal((await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: changed, signature: sig, token: tokenOf(v) })])).code, ERR.BadSignature)
  assert.equal(balance(thief), 0n)
})

test('a close pays the platform fee too', async () => {
  const v = await setup(TOKEN_2022_PROGRAM, 35, 690n * UNIT)
  const dest = (await generateKeyPairSigner()).address
  const platform = (await generateKeyPairSigner()).address
  svm.airdrop(platform, lamports(SOL / 100n))
  const o = orderFor(v, { destination: dest, kind: KIND.closeVault, amount: 0n, platform, platformFee: 500_000n })
  const r = await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, v.key.secretKey), token: tokenOf(v) })])
  assert.ok(r.ok, r.logs)
  assert.equal(balance(platform), SOL / 100n + 500_000n)
})
