// Swap routes for version 3 swap orders. The order is signed without a route (only what leaves the vault, the token
// it buys and the minimum received), so whoever brings the order builds the route when it runs:
// - mainnet: Jupiter's aggregator (the only swap program the mainnet build accepts), through its public Router API;
// - devnet: the test swap program at a fixed rate, since Jupiter does not run on devnet.
// The vault program checks the result itself; a route can only fail, not take more or give less.
import { getProgramDerivedAddress, getAddressEncoder, address, AccountRole } from '@solana/kit'
import { TOKENS, WSOL, TOKEN_PROGRAM, INPUT, tokenAccountFor, decodeOrder, netName } from './order.mjs'

export const JUPITER_API = 'https://api.jup.ag/swap/v2'
/** Devnet test rate: 1 SOL = 100 test USDC. */
export const DEVNET_USDC_PER_SOL = 100n

const role = (w, s) => (w ? (s ? AccountRole.WRITABLE_SIGNER : AccountRole.WRITABLE) : (s ? AccountRole.READONLY_SIGNER : AccountRole.READONLY))
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))

/** The mints a swap order moves: what leaves the vault and what it buys (wrapped SOL stands for SOL). */
export function swapMints(o) {
  const { usdc } = TOKENS[netName(o.network)]
  return { inMint: o.input === INPUT.usdc ? usdc : WSOL, outMint: o.outMint || WSOL }
}

/** A quote from Jupiter's Router: `taker` is the vault. Returns the swap instruction too. */
export async function jupiterBuild({ inMint, outMint, amount, taker, destination, maxAccounts = 20, slippageBps = 300, apiKey, fetchImpl = fetch }) {
  const q = new URLSearchParams({ inputMint: inMint, outputMint: outMint, amount: String(amount), taker, slippageBps: String(slippageBps), maxAccounts: String(maxAccounts), wrapAndUnwrapSol: 'false', transactionVersion: '1' })
  if (destination) q.set('destinationTokenAccount', destination)
  const r = await fetchImpl(`${JUPITER_API}/build?${q}`, apiKey ? { headers: { 'x-api-key': apiKey } } : {})
  const j = await r.json().catch(() => ({}))
  if (!r.ok || !j.swapInstruction) throw new Error(j.error || j.message || `Jupiter answered ${r.status}`)
  const ix = j.swapInstruction
  if (ix.programId !== TOKENS.mainnet.swapProgram) throw new Error('Jupiter gave a route through another program')
  return {
    outAmount: BigInt(j.outAmount),
    route: { accounts: ix.accounts.map(a => ({ address: address(a.pubkey), role: role(a.isWritable, a.isSigner) })), data: b64(ix.data) },
  }
}

/** The devnet rate for an amount (raw units). */
export function devnetQuote({ input, amount }) {
  const a = BigInt(amount)
  return input === INPUT.usdc ? a * 1_000_000_000n / (DEVNET_USDC_PER_SOL * 1_000_000n) : a * DEVNET_USDC_PER_SOL * 1_000_000n / 1_000_000_000n
}

/** The test swap program's route for an order (devnet and tests). `mode` 1 and 2 are cheating routes, for tests. */
export async function testRoute({ order, input, output, out, mode = 0, extra = [] }) {
  const o = order instanceof Uint8Array ? decodeOrder(order) : order
  const { swapProgram } = TOKENS.devnet
  const { inMint, outMint } = swapMints(o)
  const [pool] = await getProgramDerivedAddress({ programAddress: swapProgram, seeds: ['pool'] })
  const poolIn = await tokenAccountFor(pool, inMint, TOKEN_PROGRAM), poolOut = await tokenAccountFor(pool, outMint, TOKEN_PROGRAM)
  const data = new Uint8Array(17)
  const v = new DataView(data.buffer)
  v.setBigUint64(0, o.amount, true)
  v.setBigUint64(8, BigInt(out ?? devnetQuote({ input: o.input, amount: o.amount })), true)
  data[16] = mode
  const W = a => ({ address: a, role: AccountRole.WRITABLE }), R = a => ({ address: a, role: AccountRole.READONLY })
  return { pool, poolIn, poolOut, route: { accounts: [W(o.vault), W(input), W(output), W(poolIn), W(poolOut), R(pool), R(TOKEN_PROGRAM), ...extra], data } }
}

// Pump's two swap programs (the PumpSwap AMM and the pump.fun bonding curve) keep a small per-buyer volume account
// and make it on a buyer's first buy, charging the buyer. A vault is a program account, so the System Program will
// not take that rent from it and the swap fails ("`from` must not carry data"). Both programs also have
// init_user_volume_accumulator, which lets any wallet pay for that account: whoever runs the order makes it first.
// The account only records volume; it holds nothing of the vault's and cannot move its funds.
export const PUMP_PROGRAMS = [address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'), address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P')]
const INIT_VOLUME = Uint8Array.from([94, 6, 202, 115, 255, 96, 232, 183])
const SYSTEM = address('11111111111111111111111111111111')
const enc = new TextEncoder()

/** Instructions that make the per-buyer accounts a route needs and that do not exist yet, paid by `payer`.
 * `exists(address)` tells whether an account is already on chain. */
export async function buyerAccountIxs({ route, buyer, payer, exists }) {
  const inRoute = new Set(route.accounts.map(a => a.address))
  const ixs = []
  for (const programAddress of PUMP_PROGRAMS) {
    if (!inRoute.has(programAddress)) continue
    const [volume] = await getProgramDerivedAddress({ programAddress, seeds: [enc.encode('user_volume_accumulator'), getAddressEncoder().encode(buyer)] })
    if (!inRoute.has(volume) || await exists(volume)) continue
    const [events] = await getProgramDerivedAddress({ programAddress, seeds: [enc.encode('__event_authority')] })
    ixs.push({ programAddress, data: INIT_VOLUME, accounts: [
      { address: payer, role: role(true, true) }, { address: buyer, role: role(false, false) }, { address: volume, role: role(true, false) },
      { address: SYSTEM, role: role(false, false) }, { address: events, role: role(false, false) }, { address: programAddress, role: role(false, false) }] })
  }
  return ixs
}
