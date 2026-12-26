// A vault made by the program before the token burn keeps working after the upgrade: orders that burn
// nothing run, an order that burns is refused. Needs the old build: see the bottom of this file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports,
} from '@solana/kit'
import { sha256 } from '@noble/hashes/sha2.js'
import { newKey, vaultFor, encodeOrder, signOrder, executeIx, nextOrderNumber, NETWORK, KIND, SYSTEM_PROGRAM } from '../sdk/order.mjs'

const SO = new URL('../program/target/deploy/brainblox_openrelay.so', import.meta.url).pathname
const OLD = process.env.OLD_SO || new URL('../program/target-old/deploy/brainblox_openrelay.so', import.meta.url).pathname
const SOL = 1_000_000_000n

async function send(svm, signer, ixs) {
  const msg = pipe(createTransactionMessage({ version: 1 }), m => setTransactionMessageFeePayerSigner(signer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
    m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 2_000_000 }, m),
    m => appendTransactionMessageInstructions(ixs, m))
  const res = svm.sendTransaction(await signTransactionMessageWithSigners(msg)); svm.expireBlockhash()
  if (res instanceof FailedTransactionMetadata) { const logs = res.meta().logs().join('\n'); const m = logs.match(/custom program error: 0x([0-9a-f]+)/); return { ok: false, code: m ? parseInt(m[1], 16) : null, logs } }
  return { ok: true }
}

test('a vault made before the upgrade still runs orders that burn nothing', { skip: !existsSync(OLD) && 'no old build' }, async () => {
  const svm = new LiteSVM()
  const program = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(program, OLD)
  const payer = await generateKeyPairSigner(); svm.airdrop(payer.address, lamports(10n * SOL))
  const key = newKey(new Uint8Array(32).fill(51))
  const { vault, bump } = await vaultFor(program, key.publicKey)
  // the old program's vault: 20,560 bytes, made in three GrowVault steps and a LockVault
  const accounts = [{ address: payer.address, role: 3, signer: payer }, { address: vault, role: 1 }, { address: SYSTEM_PROGRAM, role: 0 }]
  const grow = new Uint8Array([2, bump, ...sha256(key.publicKey)]), lock = new Uint8Array([0, bump, ...key.publicKey])
  const r0 = await send(svm, payer, [1, 2, 3].map(() => ({ programAddress: program, accounts, data: grow })).concat([{ programAddress: program, accounts: accounts.slice(0, 2), data: lock }]))
  assert.ok(r0.ok, r0.logs)
  assert.equal(svm.getAccount(vault).data.length, 20560)
  svm.airdrop(vault, lamports(SOL / 2n))
  svm.addProgramFromFile(program, SO) // the upgrade
  const dest = (await generateKeyPairSigner()).address
  const o = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 0n, expires: svm.getClock().unixTimestamp + 600n, kind: KIND.sendSol, destination: dest, amount: SOL / 10n, fee: 1_000_000n })
  const r1 = await send(svm, payer, [executeIx({ program, relayer: payer, vault, destination: dest, order: o, signature: signOrder(o, key.secretKey) })])
  assert.ok(r1.ok, r1.logs)
  assert.equal(svm.getBalance(dest), SOL / 10n)
  assert.equal(nextOrderNumber(svm.getAccount(vault).data), 1n)
  // growing an open old vault again is refused
  assert.equal((await send(svm, payer, [{ programAddress: program, accounts, data: grow }])).code, 4)
  // a burn needs a vault made since
  const b = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 1n, expires: svm.getClock().unixTimestamp + 600n, kind: KIND.sendSol, destination: dest, amount: 1n, fee: 1_000_000n, burnMint: dest, burn: 1n })
  assert.equal((await send(svm, payer, [executeIx({ program, relayer: payer, vault, destination: dest, order: b, signature: signOrder(b, key.secretKey), token: { vaultToken: dest, mint: dest } })])).code, 18)
  // and an old vault closes as before
  const c = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 1n, expires: svm.getClock().unixTimestamp + 600n, kind: KIND.closeVault, destination: dest, amount: 0n, fee: 1_000_000n })
  const r2 = await send(svm, payer, [executeIx({ program, relayer: payer, vault, destination: dest, order: c, signature: signOrder(c, key.secretKey) })])
  assert.ok(r2.ok, r2.logs)
  assert.equal(svm.getAccount(vault).data.length, 16)
})
// Old build: git worktree add /tmp/or-old <commit before the burn> && (cd /tmp/or-old/program && CARGO_TARGET_DIR=../../brainblox-openrelay/program/target-old cargo build-sbf --arch v3)

test('version 1 orders from this SDK still run on the first program (the one the app uses on devnet)', { skip: !existsSync(OLD) && 'no old build' }, async () => {
  const svm = new LiteSVM()
  const program = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(program, OLD)
  const payer = await generateKeyPairSigner(); svm.airdrop(payer.address, lamports(10n * SOL))
  const key = newKey(new Uint8Array(32).fill(52))
  const { vault, bump } = await vaultFor(program, key.publicKey)
  const accounts = [{ address: payer.address, role: 3, signer: payer }, { address: vault, role: 1 }, { address: SYSTEM_PROGRAM, role: 0 }]
  const grow = new Uint8Array([2, bump, ...sha256(key.publicKey)]), lock = new Uint8Array([0, bump, ...key.publicKey])
  assert.ok((await send(svm, payer, [1, 2, 3].map(() => ({ programAddress: program, accounts, data: grow })).concat([{ programAddress: program, accounts: accounts.slice(0, 2), data: lock }]))).ok)
  svm.airdrop(vault, lamports(SOL / 2n))
  const dest = (await generateKeyPairSigner()).address
  const o = encodeOrder({ version: 1, network: NETWORK.devnet, program, vault, number: 0n, expires: svm.getClock().unixTimestamp + 600n, kind: KIND.sendSol, destination: dest, amount: SOL / 10n, fee: 10_000n })
  assert.equal(o.length, 158)
  const r = await send(svm, payer, [executeIx({ program, relayer: payer, vault, destination: dest, order: o, signature: signOrder(o, key.secretKey) })])
  assert.ok(r.ok, r.logs)
  assert.equal(svm.getBalance(dest), SOL / 10n)
  // a version 2 order is refused by the first program, and a version 1 order by the new one
  const o2 = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number: 1n, expires: svm.getClock().unixTimestamp + 600n, kind: KIND.sendSol, destination: dest, amount: 1n, fee: 10_000n })
  assert.ok(!(await send(svm, payer, [executeIx({ program, relayer: payer, vault, destination: dest, order: o2, signature: signOrder(o2, key.secretKey) })])).ok)
  svm.addProgramFromFile(program, SO)
  const o1 = encodeOrder({ version: 1, network: NETWORK.devnet, program, vault, number: 1n, expires: svm.getClock().unixTimestamp + 600n, kind: KIND.sendSol, destination: dest, amount: 1n, fee: 10_000n })
  assert.ok(!(await send(svm, payer, [executeIx({ program, relayer: payer, vault, destination: dest, order: o1, signature: signOrder(o1, key.secretKey) })])).ok)
})
