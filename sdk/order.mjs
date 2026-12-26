// Brainblox open relay: build, sign and send orders for an ML-DSA-44 vault.
// The byte layout is in ORDER.md and must match program/src/lib.rs.
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { getAddressEncoder, getAddressDecoder, getProgramDerivedAddress, AccountRole, address } from '@solana/kit'

export const DOMAIN = new TextEncoder().encode('brainblox-openrelay')
/**
 * Three order formats: version 1 (158 bytes) for the first program, still the one the Brainblox app uses on devnet;
 * version 2 (238 bytes, with a token burn and a platform fee); and version 3 (279 bytes: also USDC and swaps) for the
 * program on mainnet and its devnet test copy, which reads versions 2 and 3. The byte at 19 says which; the network
 * byte is at 20 in all of them.
 */
export const VERSION = 3
export const ORDER_LENS = { 1: 158, 2: 238, 3: 279 }
export const NETWORK = { devnet: 1, mainnet: 2 }
/** sendUsdc and swap need version 3. */
export const KIND = { sendSol: 1, closeVault: 2, sendUsdc: 3, swap: 4 }
/** Version 3: what leaves the vault in a swap or a send. */
export const INPUT = { sol: 0, usdc: 1 }
export const ORDER_LEN = 279
/** The most one order can take out, amount and fee together, for now (the program refuses more). */
export const MAX_PER_ORDER = 1_000_000_000n
/** The most USDC one order can take out (amount and USDC fee together), for now. */
export const MAX_USDC_PER_ORDER = 100_000_000n
export const SIGNATURE_LEN = 2420
export const PUBLIC_KEY_LEN = 1312
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111')
export const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
export const TOKEN_2022_PROGRAM = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
export const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
export const WSOL = address('So11111111111111111111111111111111111111112')
export const RENT_SYSVAR = address('SysvarRent111111111111111111111111111111111')
/** Built into each program build: the vault's second token and the only program a swap may go through. */
export const TOKENS = {
  mainnet: { usdc: address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), swapProgram: address('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4') },
  devnet: { usdc: address('6BT3AzqDYsoGP1nE8REENJeR46mJSSSCCMs1VpFdy6Z9'), swapProgram: address('58KLKg3dpXa3Yf9UWHJZk79XC7qSzrHtoWaVWYJFMhjB') },
}
export const netName = n => (n === NETWORK.mainnet ? 'mainnet' : 'devnet')

const enc = getAddressEncoder()

/** A new ML-DSA-44 key. Pass a 32-byte seed to get the same key again. */
export const newKey = seed => ml_dsa44.keygen(seed)

/** The vault for an ML-DSA-44 public key: the PDA ["vault", sha256(public key)]. */
export async function vaultFor(program, publicKey) {
  const [vault, bump] = await getProgramDerivedAddress({ programAddress: program, seeds: ['vault', sha256(publicKey)] })
  return { vault, bump }
}

/**
 * The 238 bytes that get signed. Amounts in lamports (bigint), expires in unix seconds.
 * `burnMint` and `burn` (raw token units) name a token the order burns from the vault's token account; leave them out for none.
 * `platform` and `platformFee` (lamports) pay the app the order was made in; leave them out for none.
 */
export function encodeOrder({ version = VERSION, network, program, vault, number, expires, kind = KIND.sendSol, destination, amount, fee, minOut = 0n, burnMint = null, burn = 0n, platform = null, platformFee = 0n, input = INPUT.sol, outMint = null, tokenFee = 0n }) {
  if (!ORDER_LENS[version]) throw new Error('unknown order version')
  if (version === 1 && (BigInt(burn) > 0n || BigInt(platformFee) > 0n)) throw new Error('a version 1 order can not burn a token or pay a platform fee')
  if (version < 3 && (kind === KIND.sendUsdc || kind === KIND.swap || input || outMint || BigInt(tokenFee) > 0n)) throw new Error('USDC and swaps need a version 3 order')
  const b = new Uint8Array(ORDER_LENS[version])
  const v = new DataView(b.buffer)
  b.set(DOMAIN, 0)
  b[19] = version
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
  if (BigInt(burn) > 0n) {
    if (!burnMint) throw new Error('a burn needs its token mint')
    b.set(enc.encode(burnMint), 158)
    v.setBigUint64(190, BigInt(burn), true)
  }
  if (BigInt(platformFee) > 0n) {
    if (!platform) throw new Error('a platform fee needs its address')
    b.set(enc.encode(platform), 198)
    v.setBigUint64(230, BigInt(platformFee), true)
  }
  if (version === 3) {
    b[238] = input
    if (outMint) b.set(enc.encode(outMint), 239)
    v.setBigUint64(271, BigInt(tokenFee), true)
  }
  return b
}

/** The associated token account of `owner` for `mint` (works for program-owned owners like a vault too). */
export async function tokenAccountFor(owner, mint, tokenProgram = TOKEN_2022_PROGRAM) {
  const [ata] = await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [enc.encode(owner), enc.encode(tokenProgram), enc.encode(mint)] })
  return ata
}

/** Make `owner`'s associated token account for `mint` if it does not exist yet; `payer` pays its rent. */
export function createTokenAccountIx({ payer, owner, mint, account, tokenProgram = TOKEN_2022_PROGRAM }) {
  return {
    programAddress: ATA_PROGRAM,
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: account, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([1]),
  }
}

/** Sign an order offline with the vault's ML-DSA-44 secret key. */
export const signOrder = (order, secretKey) => ml_dsa44.sign(order, secretKey)

/** Vault data length: the prepared ML-DSA-44 key (20,544 bytes), sha256 of the key (32) and a 16-byte header. */
export const VAULT_LEN = 20592
export const OLD_VAULT_LEN = 20560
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

/**
 * Instruction 1: a relayer brings a signed order. The fee in the order goes to the relayer.
 * An order that burns a token also needs `token`: { vaultToken, mint, tokenProgram } and, for a close
 * while tokens are left, `destinationToken` (the destination's own token account for that mint).
 */
export function executeIx({ program, relayer, vault, destination, order, signature, token = null, extra = [], routeData = null }) {
  const platform = decodeOrder(order).platform
  if (!Object.values(ORDER_LENS).includes(order.length) || signature.length !== SIGNATURE_LEN) throw new Error('bad order or signature length')
  const route = routeData || new Uint8Array(0)
  const data = new Uint8Array(1 + order.length + SIGNATURE_LEN + route.length)
  data[0] = 1
  data.set(order, 1)
  data.set(signature, 1 + order.length)
  data.set(route, 1 + order.length + SIGNATURE_LEN)
  return {
    programAddress: program,
    accounts: [
      { address: relayer.address, role: AccountRole.WRITABLE_SIGNER, signer: relayer },
      { address: vault, role: AccountRole.WRITABLE },
      { address: destination, role: AccountRole.WRITABLE },
      ...(platform ? [{ address: platform, role: AccountRole.WRITABLE }] : []),
      ...(token ? [
        { address: token.vaultToken, role: AccountRole.WRITABLE },
        { address: token.mint, role: AccountRole.WRITABLE },
        { address: token.tokenProgram || TOKEN_2022_PROGRAM, role: AccountRole.READONLY },
        ...(token.destinationToken ? [{ address: token.destinationToken, role: AccountRole.WRITABLE }] : []),
      ] : []),
      ...extra,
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

/** Read the fields of an order, version 1 (158 bytes), 2 (238) or 3 (279); the opposite of encodeOrder. Does not check the signature. */
export function decodeOrder(b) {
  const version = Number(Object.keys(ORDER_LENS).find(k => ORDER_LENS[k] === b.length) || 0)
  if (!version) throw new Error('an order is 158, 238 or 279 bytes')
  const v = new DataView(b.buffer, b.byteOffset, b.length)
  const two = version >= 2, three = version === 3
  const domainOk = DOMAIN.every((x, i) => b[i] === x) && b[19] === version
  return {
    version,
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
    burn: two ? v.getBigUint64(190, true) : 0n,
    burnMint: two && b.subarray(158, 190).some(x => x) ? dec.decode(b.subarray(158, 190)) : null,
    platformFee: two ? v.getBigUint64(230, true) : 0n,
    platform: two && b.subarray(198, 230).some(x => x) ? dec.decode(b.subarray(198, 230)) : null,
    input: three ? b[238] : INPUT.sol,
    outMint: three && b.subarray(239, 271).some(x => x) ? dec.decode(b.subarray(239, 271)) : null,
    tokenFee: three ? v.getBigUint64(271, true) : 0n,
  }
}

/** The vault's state from its account data: open (with its next order number), closed, or still being made. */
export function vaultState(data) {
  if (!data || !data.length) return { state: 'none' }
  const d = data instanceof Uint8Array ? data : new Uint8Array(data)
  // OLD_VAULT_LEN: vaults made before the token burn (no key hash); they still run orders that burn nothing
  if ((d.length === VAULT_LEN || d.length === OLD_VAULT_LEN) && d[d.length - 16] === 1) return { state: 'open', next: nextOrderNumber(d), size: d.length }
  if (d.length === 16 && d[0] === 2) return { state: 'closed', next: nextOrderNumber(d) }
  return { state: 'partial' }
}

/**
 * The token accounts an order that burns needs, and any instruction to run first.
 * `tokenProgram` is the owner of the burn mint's account (Token or Token-2022). `vaultTokens` is what the vault's
 * token account holds now: a close with more than the burn left sends the rest to the destination's own token
 * account, made first (idempotent) and paid by `payer`; the vault token account's rent comes back to `payer` in the close.
 */
export async function burnPart({ order, tokenProgram = TOKEN_2022_PROGRAM, vaultTokens = 0n, payer }) {
  const o = order instanceof Uint8Array ? decodeOrder(order) : order
  if (!o.burn) return { token: null, pre: [] }
  const vaultToken = await tokenAccountFor(o.vault, o.burnMint, tokenProgram)
  const token = { vaultToken, mint: o.burnMint, tokenProgram }
  const pre = []
  if (o.kind === KIND.closeVault && (BigInt(vaultTokens) > o.burn || o.version === 3)) {
    // version 3 always passes the destination's token account; it is made only when tokens are left
    token.destinationToken = await tokenAccountFor(o.destination, o.burnMint, tokenProgram)
    if (BigInt(vaultTokens) > o.burn) pre.push(createTokenAccountIx({ payer, owner: o.destination, mint: o.burnMint, account: token.destinationToken, tokenProgram }))
  }
  return { token, pre }
}

const W = a => ({ address: a, role: AccountRole.WRITABLE })
const R = a => ({ address: a, role: AccountRole.READONLY })

/**
 * The accounts a version 3 order needs after the burn accounts, and the instructions to run first (all paid by
 * `payer`, the relayer, who gets the rent of any temporary account back in the same order).
 * - send USDC: `vaultUsdc` (what the vault's USDC account holds) is not needed.
 * - close: pass `vaultUsdc`, the vault's USDC now; the destination's USDC account is made when some is left.
 * - swap: pass `route`, the swap instruction ({ accounts: [{address, role}], data }) built for this order, and
 *   `outTokenProgram`, the token program of the token the swap buys.
 */
export async function v3Part({ order, payer, vaultUsdc = 0n, route = null, outTokenProgram = TOKEN_PROGRAM }) {
  const o = order instanceof Uint8Array ? decodeOrder(order) : order
  if (o.version !== 3) return { extra: [], pre: [], routeData: null }
  const { usdc, swapProgram } = TOKENS[netName(o.network)]
  const ata = (owner, mint, tp = TOKEN_PROGRAM) => tokenAccountFor(owner, mint, tp)
  const make = (owner, mint, account, tp = TOKEN_PROGRAM) => createTokenAccountIx({ payer, owner, mint, account, tokenProgram: tp })
  const vaultUsdcAcc = await ata(o.vault, usdc), vaultWsol = await ata(o.vault, WSOL)
  if (o.kind === KIND.closeVault) {
    const destUsdc = await ata(o.destination, usdc)
    return { extra: [R(TOKEN_PROGRAM), W(vaultUsdcAcc), R(usdc), W(destUsdc), W(vaultWsol)], pre: BigInt(vaultUsdc) > 0n ? [make(o.destination, usdc, destUsdc)] : [], routeData: null }
  }
  if (o.kind === KIND.sendUsdc) {
    const destUsdc = await ata(o.destination, usdc)
    const extra = [R(TOKEN_PROGRAM), W(vaultUsdcAcc), R(usdc), W(destUsdc)]
    const pre = [make(o.destination, usdc, destUsdc)]
    if (o.tokenFee > 0n) { const r = await ata(payer.address, usdc); extra.push(W(r)); pre.push(make(payer.address, usdc, r)) }
    return { extra, pre, routeData: null }
  }
  if (o.kind !== KIND.swap) return { extra: [], pre: [], routeData: null }
  if (!route) throw new Error('a swap order needs its route')
  const toVault = o.destination === o.vault
  const input = o.input === INPUT.usdc ? vaultUsdcAcc : vaultWsol
  let output
  const pre = []
  if (o.input === INPUT.sol) pre.push(make(o.vault, WSOL, vaultWsol))
  if (!o.outMint) { output = vaultWsol; pre.push(make(o.vault, WSOL, vaultWsol)) }
  else if (toVault) output = vaultUsdcAcc
  else { output = await ata(o.destination, o.outMint, outTokenProgram); pre.push(make(o.destination, o.outMint, output, outTokenProgram)) }
  const extra = [R(TOKEN_PROGRAM), W(input), W(output), R(swapProgram), R(RENT_SYSVAR)]
  if (o.tokenFee > 0n) { const r = await ata(payer.address, usdc); extra.push(R(usdc), W(r)); pre.push(make(payer.address, usdc, r)) }
  // The route's accounts as the swap program wants them. The vault signs inside the program, so it is not a signer here.
  for (const a of route.accounts) extra.push({ address: a.address, role: a.address === o.vault ? AccountRole.WRITABLE : (a.role & 1 ? AccountRole.WRITABLE : AccountRole.READONLY) })
  return { extra, pre, routeData: route.data, input, output }
}
