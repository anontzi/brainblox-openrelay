// Brainblox open relay: build, sign and send orders for an ML-DSA-44 vault.
// The byte layout is in ORDER.md and must match program/src/lib.rs.
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { getAddressEncoder, getAddressDecoder, getProgramDerivedAddress, AccountRole, address } from '@solana/kit'

export const DOMAIN = new TextEncoder().encode('brainblox-openrelay')
export const VERSION = 1
export const NETWORK = { devnet: 1, mainnet: 2 }
export const KIND = { sendSol: 1, closeVault: 2 }
export const ORDER_LEN = 158
/** The most one order can take out, amount and fee together, for now (the program refuses more). */
export const MAX_PER_ORDER = 1_000_000_000n
export const SIGNATURE_LEN = 2420
export const PUBLIC_KEY_LEN = 1312
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111')

const enc = getAddressEncoder()

/** A new ML-DSA-44 key. Pass a 32-byte seed to get the same key again. */
export const newKey = seed => ml_dsa44.keygen(seed)

/** The vault for an ML-DSA-44 public key: the PDA ["vault", sha256(public key)]. */
export async function vaultFor(program, publicKey) {
  const [vault, bump] = await getProgramDerivedAddress({ programAddress: program, seeds: ['vault', sha256(publicKey)] })
  return { vault, bump }
}

/** The 158 bytes that get signed. Amounts in lamports (bigint), expires in unix seconds. */
export function encodeOrder({ network, program, vault, number, expires, kind = KIND.sendSol, destination, amount, fee, minOut = 0n }) {
  const b = new Uint8Array(ORDER_LEN)
  const v = new DataView(b.buffer)
  b.set(DOMAIN, 0)
  b[19] = VERSION
  b[20] = network
  b.set(enc.encode(program), 21)
  b.set(enc.encode(vault), 53)
  v.setBigUint64(85, BigInt(number), true)
  v.setBigInt64(93, BigInt(expires), true)
  b[101] = kind
  b.set(enc.encode(destination), 102)
  v.setBigUint64(134, BigInt(amount), true)
  v.setBigUint64(142, BigInt(fee), true)
  v.setBigUint64(150, BigInt(minOut), true)
  return b
}

/** Sign an order offline with the vault's ML-DSA-44 secret key. */
export const signOrder = (order, secretKey) => ml_dsa44.sign(order, secretKey)

/** Vault data length: the prepared ML-DSA-44 key (20,544 bytes) and a 16-byte header. */
export const VAULT_LEN = 20560
const GROW_STEP = 10240

/**
 * The instructions that make a vault and lock its key, all for one transaction (send it as a v1 transaction).
 * A program can grow an account by 10,240 bytes per instruction, so it takes three GrowVault steps, then LockVault.
 * Anyone can pay for it; only the key whose sha256 made the address can be locked in.
 */
export function createVaultIxs({ program, payer, vault, bump, publicKey }) {
  if (publicKey.length !== PUBLIC_KEY_LEN) throw new Error('ML-DSA-44 public key must be 1,312 bytes')
  const accounts = [
    { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
    { address: vault, role: AccountRole.WRITABLE },
    { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
  ]
  const grow = new Uint8Array(2 + 32)
  grow[0] = 2
  grow[1] = bump
  grow.set(sha256(publicKey), 2)
  const lock = new Uint8Array(2 + PUBLIC_KEY_LEN)
  lock[0] = 0
  lock[1] = bump
  lock.set(publicKey, 2)
  const steps = Math.ceil(VAULT_LEN / GROW_STEP)
  return [
    ...Array.from({ length: steps }, () => ({ programAddress: program, accounts, data: grow })),
    { programAddress: program, accounts: accounts.slice(0, 2), data: lock },
  ]
}

/** Instruction 1: a relayer brings a signed order. The fee in the order goes to the relayer. */
export function executeIx({ program, relayer, vault, destination, order, signature }) {
  if (order.length !== ORDER_LEN || signature.length !== SIGNATURE_LEN) throw new Error('bad order or signature length')
  const data = new Uint8Array(1 + ORDER_LEN + SIGNATURE_LEN)
  data[0] = 1
  data.set(order, 1)
  data.set(signature, 1 + ORDER_LEN)
  return {
    programAddress: program,
    accounts: [
      { address: relayer.address, role: AccountRole.WRITABLE_SIGNER, signer: relayer },
      { address: vault, role: AccountRole.WRITABLE },
      { address: destination, role: AccountRole.WRITABLE },
    ],
    data,
  }
}

/** Read a vault's next order number: the last 8 bytes, for an open vault and for a closed one (16 bytes). */
export function nextOrderNumber(vaultData) {
  const d = vaultData instanceof Uint8Array ? vaultData : new Uint8Array(vaultData)
  return new DataView(d.buffer, d.byteOffset).getBigUint64(d.length - 8, true)
}

const dec = getAddressDecoder()

/** Read the fields of a 158-byte order (the opposite of encodeOrder). Does not check the signature. */
export function decodeOrder(b) {
  if (b.length !== ORDER_LEN) throw new Error('an order is 158 bytes')
  const v = new DataView(b.buffer, b.byteOffset, b.length)
  const domainOk = DOMAIN.every((x, i) => b[i] === x) && b[19] === VERSION
  return {
    domainOk,
    network: b[20],
    program: dec.decode(b.subarray(21, 53)),
    vault: dec.decode(b.subarray(53, 85)),
    number: v.getBigUint64(85, true),
    expires: v.getBigInt64(93, true),
    kind: b[101],
    destination: dec.decode(b.subarray(102, 134)),
    amount: v.getBigUint64(134, true),
    fee: v.getBigUint64(142, true),
    minOut: v.getBigUint64(150, true),
  }
}

/** The vault's state from its account data: open (with its next order number), closed, or still being made. */
export function vaultState(data) {
  if (!data || !data.length) return { state: 'none' }
  const d = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (d.length === VAULT_LEN && d[VAULT_LEN - 16] === 1) return { state: 'open', next: nextOrderNumber(d) }
  if (d.length === 16 && d[0] === 2) return { state: 'closed', next: nextOrderNumber(d) }
  return { state: 'partial' }
}
