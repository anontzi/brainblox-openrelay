// Take everything out of a Vault v1 from the terminal. No web page needed.
//
//   node tools/exit-v1.mjs
//
// It asks for your 24 words (typed hidden, they never leave this computer) and the Solana address that gets the funds,
// shows what will happen, and waits for you to type YES. It then signs the close order here with ML-DSA-44 and sends
// only the signed order to a relayer. The relayer pays Solana's fee and takes the fee written in the order.
// Everything goes to your address: SOL (the rent deposit included), USDC and $BBLX. 69 $BBLX are burned per order.
// A vault holding fewer than 69 $BBLX burns none, and that $BBLX stays behind (the script warns you first).
// Other tokens someone sent to the vault address are not moved: Vault v1 only handles SOL, USDC and $BBLX.
// Options:  --relayer <url>  use another relayer, for example your own (relayer/relayer.mjs)
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { sha256 } from '@noble/hashes/sha2.js'
import { address } from '@solana/kit'
import { WORDS } from './bip39-english.mjs'
import { newKey, encodeOrder, signOrder, NETWORK, KIND, MAX_PER_ORDER } from '../sdk/order.mjs'

export const PROGRAM = '3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743'   // Vault v1 on mainnet, final (no upgrade authority)
const DEFAULT_RELAYER = 'https://relay.brainblox.world/mainnet'
const SOL = 1_000_000_000n, BURN = 69_000_000n
const feeFor = l => 1_000_000n + l * 10n / 10_000n   // 0.001 SOL plus 0.1%
const mostWithFee = cap => { let lo = 0n, hi = cap; while (lo < hi) { const m = (lo + hi + 1n) / 2n; if (m + feeFor(m) <= cap) lo = m; else hi = m - 1n } return lo }
const amount = (v, d) => { const s = 10n ** BigInt(d), f = (v % s).toString().padStart(d, '0').replace(/0+$/, ''); return `${v / s}${f ? '.' + f : ''}` }

/** The 32-byte ML-DSA-44 seed behind the 24 words (BIP39 encoding; not a Solana wallet phrase). */
export function wordsToSeed(text) {
  const words = text.toLowerCase().trim().split(/[\s,]+/).filter(Boolean)
  if (words.length !== 24) throw new Error(`Enter all 24 words (you entered ${words.length}).`)
  if (words.some(w => !WORDS.includes(w))) throw new Error('One of the words is not in the word list. Check the spelling.')
  const bits = words.map(w => WORDS.indexOf(w).toString(2).padStart(11, '0')).join('')
  const seed = Uint8Array.from({ length: 32 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2))
  if (sha256(seed)[0] !== parseInt(bits.slice(256), 2)) throw new Error('These words do not check out. Check their order and spelling.')
  return seed
}

/** The signed orders that empty the vault: send orders first if it holds more than one close may take, then the close. */
export function closeOrders({ info, to, secretKey, now = Math.floor(Date.now() / 1000), program = PROGRAM }) {
  const rent = BigInt(info.rent), sends = []
  let left = BigInt(info.balance)
  const limit = SOL + rent - 20_000_000n
  while (left > limit) {
    const chunk = mostWithFee(SOL)
    const a = left - limit < chunk ? left - limit + 1_000_000n : chunk
    sends.push(a); left -= a + feeFor(a)
  }
  const closeFee = feeFor(left > rent ? left - rent : 0n)
  const held = BigInt(info.tokens || 0), burns = held >= BURN && !!info.burnMint
  if (sends.length && burns && held < BURN * BigInt(sends.length + 1)) throw new Error(`Emptying this vault takes ${sends.length + 1} orders, so it needs ${amount(BURN * BigInt(sends.length + 1), 6)} $BBLX. Send more $BBLX to the vault address first.`)
  let number = BigInt(info.next)
  const order = (kind, a, fee) => {
    const o = encodeOrder({ version: 3, network: NETWORK.mainnet, program: address(program), vault: address(info.vault), number: number++, expires: BigInt(now + 3600), kind, destination: address(to), amount: a, fee, ...(burns && { burnMint: address(info.burnMint), burn: BURN }) })
    return { kind, amount: a, fee, order: o, signature: signOrder(o, secretKey) }
  }
  return [...sends.map(a => order(KIND.sendSol, a, feeFor(a))), order(KIND.closeVault, 0n, closeFee)]
}

const b64 = u => Buffer.from(u).toString('base64')
export async function api(base, path, body) {
  const r = await fetch(base + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
  const j = await r.json().catch(() => ({ error: 'the relayer did not answer' }))
  if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status)
  return j
}

function prompter() {
  let hidden = false
  const output = new Writable({ write(chunk, _, done) { if (!hidden) process.stdout.write(chunk); done() } })
  const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY })
  const lines = rl[Symbol.asyncIterator]()
  const ask = async (question, secret = false) => {
    process.stdout.write(question)
    hidden = secret
    const { value } = await lines.next()
    hidden = false
    if (secret) process.stdout.write('\n')
    return (value || '').trim()
  }
  return { ask, close: () => rl.close() }
}

async function main() {
  const i = process.argv.indexOf('--relayer')
  const base = (i > 0 ? process.argv[i + 1] : DEFAULT_RELAYER).replace(/\/$/, '')
  const { ask, close } = prompter()
  try {
    console.log('Vault v1 exit (Solana mainnet). Your words stay on this computer.')
    const seed = wordsToSeed(await ask('Your 24 words (hidden): ', true))
    const keys = newKey(seed)
    const pk = encodeURIComponent(b64(keys.publicKey))
    let info = await api(base, '/vault/' + pk)
    console.log(`Vault address: ${info.vault}`)
    if (info.state === 'closed') return console.log('This vault is already closed.')
    if (info.state !== 'open') {
      if (BigInt(info.balance) < BigInt(info.rent)) {
        return console.log(BigInt(info.balance) === 0n ? 'No Vault v1 holds anything for these words.'
          : `This address holds ${amount(BigInt(info.balance), 9)} SOL but the vault was never made. Send it ${amount(BigInt(info.rent) - BigInt(info.balance), 9)} more SOL, then run this again.`)
      }
      console.log('The vault holds funds but was never made. Making it now (needed to take them out).')
      await api(base, '/vault', { publicKey: b64(keys.publicKey) })
      info = await api(base, '/vault/' + pk)
      if (info.state !== 'open') return console.log('The vault is not ready yet. Run this again in a minute.')
    }
    console.log(`It holds: ${amount(BigInt(info.balance), 9)} SOL (rent deposit included), ${amount(BigInt(info.usdc || 0), 6)} USDC, ${amount(BigInt(info.tokens || 0), 6)} BBLX`)
    const to = await ask('Solana address that gets everything: ')
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to)) throw new Error('That is not a Solana address.')
    address(to)
    if (to === info.vault) throw new Error('That is the vault itself.')
    const orders = closeOrders({ info, to, secretKey: keys.secretKey })
    const fees = orders.reduce((s, o) => s + o.fee, 0n), held = BigInt(info.tokens || 0), burns = held >= BURN
    console.log(`\nSend everything to: ${to}\nOrders: ${orders.length}\nRelayer fee: ${amount(fees, 9)} SOL`)
    if (burns) console.log(`Burned: ${amount(BURN * BigInt(orders.length), 6)} BBLX`)
    else if (held > 0n) console.log(`WARNING: your ${amount(held, 6)} BBLX will STAY in the vault (moving it needs a burn of 69).\nTo take it out too, stop now, send BBLX to ${info.vault} until it holds more than 69, and run this again.`)
    console.log('This closes the vault.')
    if (await ask('Type YES to sign and send: ') !== 'YES') return console.log('Nothing was sent.')
    for (const [n, o] of orders.entries()) {
      const r = await api(base, '/order', { order: b64(o.order), signature: b64(o.signature) })
      console.log(`Order ${n + 1} of ${orders.length} done: https://solscan.io/tx/${r.signature}`)
    }
    console.log('Done. The vault is closed.')
  } finally { close() }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch(e => { console.error('Stopped: ' + e.message); process.exitCode = 1 })
}
