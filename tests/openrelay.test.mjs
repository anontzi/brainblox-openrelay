// Every way a relayer (or anyone) could try to cheat, run against the real program in LiteSVM.
// Build the program first: npm run build
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports,
} from '@solana/kit'
import { newKey, vaultFor, encodeOrder, signOrder, createVaultIxs, executeIx, nextOrderNumber, NETWORK, KIND } from '../sdk/order.mjs'

const SO = new URL('../program/target/deploy/brainblox_openrelay.so', import.meta.url).pathname
const SOL = 1_000_000_000n
const ERR = { WrongVaultAddress: 3, VaultExists: 4, NotAVault: 5, WrongDomain: 6, WrongNetwork: 7, WrongProgram: 8, WrongVault: 9, UnknownKind: 10, WrongDestination: 11, WrongOrderNumber: 12, Expired: 13, BadSignature: 14, NotEnoughFunds: 15 }

let svm, program, payer, relayer, owner, vault, bump, cu = []

async function send(signer, ixs) {
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(signer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
    m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 2_000_000 }, m),
    m => appendTransactionMessageInstructions(ixs, m),
  )
  const tx = await signTransactionMessageWithSigners(msg)
  const res = svm.sendTransaction(tx)
  svm.expireBlockhash()
  if (res instanceof FailedTransactionMetadata) {
    const logs = res.meta().logs().join('\n')
    const m = logs.match(/custom program error: 0x([0-9a-f]+)/)
    return { ok: false, code: m ? parseInt(m[1], 16) : null, logs, err: String(res.err()) }
  }
  return { ok: true, cu: res.computeUnitsConsumed(), logs: res.logs().join('\n') }
}

const balance = a => svm.getBalance(a) ?? 0n
const now = () => svm.getClock().unixTimestamp

/** An order from the vault's owner, with fields to override. */
function order(fields = {}) {
  return encodeOrder({ network: NETWORK.devnet, program, vault, number: 0n, expires: now() + 600n, kind: KIND.sendSol, destination: fields.destination, amount: SOL / 10n, fee: 5_000_000n, ...fields })
}

async function newVault(key, fund = 2n * SOL) {
  const v = await vaultFor(program, key.publicKey)
  const r = await send(payer, createVaultIxs({ program, payer, vault: v.vault, bump: v.bump, publicKey: key.publicKey }))
  assert.ok(r.ok, r.logs)
  if (fund) svm.airdrop(v.vault, lamports(fund))
  return v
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
  owner = newKey(new Uint8Array(32).fill(7))
  ;({ vault, bump } = await newVault(owner))
})

test('a signed order runs: destination gets the amount, relayer gets the fee, order number goes up', async () => {
  const dest = (await generateKeyPairSigner()).address
  const o = order({ destination: dest })
  const before = balance(relayer.address)
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: signOrder(o, owner.secretKey) })])
  assert.ok(r.ok, r.logs)
  cu.push(r.cu)
  assert.equal(balance(dest), SOL / 10n)
  assert.ok(balance(relayer.address) > before, 'relayer is paid back more than the Solana fee')
  assert.equal(nextOrderNumber(svm.getAccount(vault).data), 1n)
})

test('the same order again is refused (replay)', async () => {
  const dest = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 1n })
  const sig = signOrder(o, owner.secretKey)
  assert.ok((await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: sig })])).ok)
  const again = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: sig })])
  assert.equal(again.code, ERR.WrongOrderNumber)
  assert.equal(balance(dest), SOL / 10n, 'paid once only')
})

test('a relayer that changes the destination is refused', async () => {
  const dest = (await generateKeyPairSigner()).address
  const thief = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 2n })
  const sig = signOrder(o, owner.secretKey)
  const changed = order({ destination: thief, number: 2n })
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: thief, order: changed, signature: sig })])
  assert.equal(r.code, ERR.BadSignature)
  assert.equal(balance(thief), 0n)
})

test('a relayer that passes another destination account than the order says is refused', async () => {
  const dest = (await generateKeyPairSigner()).address
  const thief = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 2n })
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: thief, order: o, signature: signOrder(o, owner.secretKey) })])
  assert.equal(r.code, ERR.WrongDestination)
})

test('a relayer that raises the amount or its fee is refused', async () => {
  const dest = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 2n })
  const sig = signOrder(o, owner.secretKey)
  for (const changed of [order({ destination: dest, number: 2n, amount: SOL }), order({ destination: dest, number: 2n, fee: SOL })]) {
    const r = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: changed, signature: sig })])
    assert.equal(r.code, ERR.BadSignature)
  }
})

test('an order signed by any other ML-DSA key is refused', async () => {
  const dest = (await generateKeyPairSigner()).address
  const attacker = newKey(new Uint8Array(32).fill(9))
  const o = order({ destination: dest, number: 2n })
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: signOrder(o, attacker.secretKey) })])
  assert.equal(r.code, ERR.BadSignature)
})

test('an order for one vault cannot be used on another vault', async () => {
  const other = await newVault(newKey(new Uint8Array(32).fill(3)))
  const dest = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 0n })
  const r = await send(relayer, [executeIx({ program, relayer, vault: other.vault, destination: dest, order: o, signature: signOrder(o, owner.secretKey) })])
  assert.equal(r.code, ERR.WrongVault)
})

test('an expired order is refused', async () => {
  const dest = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 2n, expires: now() - 1n })
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: signOrder(o, owner.secretKey) })])
  assert.equal(r.code, ERR.Expired)
})

test('an order signed for mainnet does not run on a devnet build', async () => {
  const dest = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 2n, network: NETWORK.mainnet })
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: signOrder(o, owner.secretKey) })])
  assert.equal(r.code, ERR.WrongNetwork)
})

test('an order for another program is refused', async () => {
  const dest = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 2n, program: (await generateKeyPairSigner()).address })
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: signOrder(o, owner.secretKey) })])
  assert.equal(r.code, ERR.WrongProgram)
})

test('an unknown order kind is refused', async () => {
  const dest = (await generateKeyPairSigner()).address
  const o = order({ destination: dest, number: 2n, kind: 99 })
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: signOrder(o, owner.secretKey) })])
  assert.equal(r.code, ERR.UnknownKind)
})

test('an order cannot take more than the vault holds, or the rent that keeps it alive', async () => {
  const dest = (await generateKeyPairSigner()).address
  const all = balance(vault)
  const o = order({ destination: dest, number: 2n, amount: all, fee: 0n })
  const r = await send(relayer, [executeIx({ program, relayer, vault, destination: dest, order: o, signature: signOrder(o, owner.secretKey) })])
  assert.equal(r.code, ERR.NotEnoughFunds)
  assert.equal(nextOrderNumber(svm.getAccount(vault).data), 2n, 'a refused order does not use up its number')
})

test('a vault key can never be replaced', async () => {
  const [grow, , , lock] = createVaultIxs({ program, payer, vault, bump, publicKey: owner.publicKey })
  assert.equal((await send(payer, [grow])).code, ERR.VaultExists, 'cannot grow a ready vault')
  assert.equal((await send(payer, [lock])).code, ERR.VaultExists, 'cannot lock it again')
  const other = newKey(new Uint8Array(32).fill(5))
  const r2 = await send(payer, [createVaultIxs({ program, payer, vault, bump, publicKey: other.publicKey })[3]])
  assert.equal(r2.code, ERR.WrongVaultAddress, 'another key cannot claim this vault address')
})

test('SOL sent to a vault address before the vault exists is kept', async () => {
  const key = newKey(new Uint8Array(32).fill(11))
  const v = await vaultFor(program, key.publicKey)
  svm.airdrop(v.vault, lamports(SOL))
  const r = await send(payer, createVaultIxs({ program, payer, vault: v.vault, bump: v.bump, publicKey: key.publicKey }))
  assert.ok(r.ok, r.logs)
  assert.ok(balance(v.vault) >= SOL)
  const dest = (await generateKeyPairSigner()).address
  const o = encodeOrder({ network: NETWORK.devnet, program, vault: v.vault, number: 0n, expires: now() + 600n, destination: dest, amount: SOL / 2n, fee: 0n })
  assert.ok((await send(relayer, [executeIx({ program, relayer, vault: v.vault, destination: dest, order: o, signature: signOrder(o, key.secretKey) })])).ok)
  assert.equal(balance(dest), SOL / 2n)
})

test('compute used by one order', () => {
  console.log(`  one order with an ML-DSA-44 check: ${cu[0]} compute units`)
  assert.ok(cu[0] < 1_400_000)
})
