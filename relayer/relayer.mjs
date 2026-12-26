// Brainblox open relayer: anyone can run one. It takes orders signed offline with ML-DSA-44, checks them,
// simulates them, and sends them as v1 transactions, paying Solana's Ed25519 fee from its own key.
// It never holds anyone's funds: the program pays it the fee written in each order.
//
//   RPC_URL=https://api.devnet.solana.com PROGRAM_ID=<id> NETWORK=devnet RELAYER_KEY=relayer.json node relayer/relayer.mjs
//
// Env: RPC_URL, PROGRAM_ID, NETWORK (devnet|mainnet), RELAYER_KEY (path to a 64-byte keypair JSON)
//      or RELAYER_KEY_JSON (the same JSON array as text, for hosts where secrets are environment variables),
//      PORT (default 8787), MIN_FEE (lamports an order must pay, default 10000).
// HTTP:
//   GET  /health            program, network, relayer address, minimum fee
//   GET  /vault/:publicKey  vault address, state, next order number, balance and the deposit it needs (public key as base64)
//   POST /vault  {publicKey}            make the vault once its address holds enough SOL for its rent (base64)
//   POST /order  {order, signature}     check, simulate and send a signed order (base64)
// Board: it also watches the open board on Edgenet. An order nobody has executed within WAIT seconds
// (default 120) is executed by this relayer. BOARD_WATCH=0 turns this off; BOARD_URL sets the Edgenet RPC.
import http from 'node:http'
import { readFileSync } from 'node:fs'
import {
  createSolanaRpc, createKeyPairSignerFromBytes, address, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageConfig, appendTransactionMessageInstructions,
  signTransactionMessageWithSigners, getBase64EncodedWireTransaction, getSignatureFromTransaction,
} from '@solana/kit'
import { readBoard, EDGENET } from '../sdk/board.mjs'
import { decodeOrder, executeIx, createVaultIxs, vaultFor, vaultState, NETWORK, KIND, ORDER_LEN, SIGNATURE_LEN, PUBLIC_KEY_LEN, VAULT_LEN, MAX_PER_ORDER } from '../sdk/order.mjs'

const env = process.env
const need = k => env[k] || (console.error(`set ${k}`), process.exit(1))
const rpc = createSolanaRpc(need('RPC_URL'))
const program = address(need('PROGRAM_ID'))
const network = NETWORK[env.NETWORK || 'devnet'] ?? (console.error('NETWORK is devnet or mainnet'), process.exit(1))
const keyJson = env.RELAYER_KEY_JSON || readFileSync(need('RELAYER_KEY'), 'utf8')
const relayer = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(keyJson)))
const MIN_FEE = BigInt(env.MIN_FEE || 10000)
const PORT = Number(env.PORT || 8787)
// An order with its ML-DSA-44 check uses about 275k compute units; locking a key (preparing it) uses more.
const CU_ORDER = 600_000, CU_VAULT = 1_400_000

const json = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x)
const b64 = s => new Uint8Array(Buffer.from(String(s || ''), 'base64'))
class Refused extends Error {}

async function accountData(a) {
  const { value } = await rpc.getAccountInfo(a, { encoding: 'base64' }).send()
  return value ? { data: b64(value.data[0]), lamports: value.lamports } : null
}

async function sendIxs(ixs, cu = CU_ORDER) {
  const { value: blockhash } = await rpc.getLatestBlockhash().send()
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(relayer, m),
    m => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    m => setTransactionMessageConfig({ computeUnitLimit: cu, loadedAccountsDataSizeLimit: 1024 * 1024 }, m),
    m => appendTransactionMessageInstructions(ixs, m),
  )
  const tx = await signTransactionMessageWithSigners(msg)
  const wire = getBase64EncodedWireTransaction(tx)
  // Simulate first, so a bad order costs the relayer nothing.
  const sim = await rpc.simulateTransaction(wire, { encoding: 'base64', sigVerify: true }).send()
  if (sim.value.err) {
    const logs = sim.value.logs || []
    const code = logs.join('\n').match(/custom program error: 0x([0-9a-f]+)/)
    throw new Refused(code ? `refused by the program: ${ERRORS[parseInt(code[1], 16)] || code[1]}` : `simulation failed: ${json(sim.value.err)}\n${logs.slice(-6).join('\n')}`)
  }
  const signature = getSignatureFromTransaction(tx)
  await rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true }).send()
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 1000))
    const { value: [st] } = await rpc.getSignatureStatuses([signature]).send()
    if (st?.err) throw new Error(`sent but failed: ${json(st.err)}`)
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return { signature, units: sim.value.unitsConsumed?.toString() }
  }
  return { signature, pending: true }
}

const ERRORS = { 1: 'bad instruction', 2: 'bad accounts', 3: 'wrong vault address', 4: 'vault already exists', 5: 'not a vault', 6: 'not a Brainblox order', 7: 'wrong network', 8: 'wrong program', 9: 'wrong vault', 10: 'unknown order kind', 11: 'wrong destination', 12: 'wrong order number', 13: 'expired', 14: 'bad signature', 15: 'not enough funds', 16: 'bad order', 17: 'too big: at most 1 SOL per order for now (a close: 1 SOL plus the vault rent, so send some out first)' }

async function vaultInfo(publicKey) {
  if (publicKey.length !== PUBLIC_KEY_LEN) throw new Refused('an ML-DSA-44 public key is 1,312 bytes')
  const { vault, bump } = await vaultFor(program, publicKey)
  const acc = await accountData(vault)
  const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(VAULT_LEN)).send()
  const st = vaultState(acc?.data)
  return { vault, bump, ...st, next: st.next?.toString(), balance: (acc?.lamports ?? 0n).toString(), rent: rent.toString() }
}

async function makeVault(publicKey) {
  const info = await vaultInfo(publicKey)
  if (info.state === 'open') throw new Refused('this vault is already made')
  // The vault's rent comes from SOL already sent to its address, so a relayer only pays the transaction fee.
  if (BigInt(info.balance) < BigInt(info.rent)) throw new Refused(`send at least ${Number(info.rent) / 1e9} SOL to ${info.vault} first; it becomes the vault's refundable deposit`)
  const ixs = createVaultIxs({ program, payer: relayer, vault: info.vault, bump: info.bump, publicKey })
  return { vault: info.vault, ...(await sendIxs(ixs, CU_VAULT)) }
}

async function relay(order, signature) {
  if (order.length !== ORDER_LEN || signature.length !== SIGNATURE_LEN) throw new Refused('an order is 158 bytes and its signature 2,420')
  const o = decodeOrder(order)
  if (!o.domainOk) throw new Refused('not a Brainblox order')
  if (o.network !== network) throw new Refused('this relayer is on another network')
  if (o.program !== program) throw new Refused('this order is for another program')
  if (![KIND.sendSol, KIND.closeVault].includes(o.kind)) throw new Refused('unknown order kind')
  if (o.kind === KIND.sendSol && o.amount + o.fee > MAX_PER_ORDER) throw new Refused('an order takes at most 1 SOL (amount and fee together) for now')
  if (o.fee < MIN_FEE) throw new Refused(`this relayer asks at least ${MIN_FEE} lamports per order`)
  if (o.expires < BigInt(Math.floor(Date.now() / 1000))) throw new Refused('this order has expired')
  const st = vaultState((await accountData(o.vault))?.data)
  if (st.state !== 'open') throw new Refused('the vault is not open')
  if (st.next !== o.number) throw new Refused(`the vault expects order number ${st.next}, this is ${o.number}`)
  return sendIxs([executeIx({ program, relayer, vault: o.vault, destination: o.destination, order, signature })])
}

// One transaction at a time, so two orders for the same vault never race.
let queue = Promise.resolve()
const serial = fn => (queue = queue.then(fn, fn))

const server = http.createServer(async (req, res) => {
  const reply = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' })
    res.end(json(body))
  }
  if (req.method === 'OPTIONS') return reply(204, {})
  try {
    const url = new URL(req.url, 'http://x')
    if (req.method === 'GET' && url.pathname === '/health') return reply(200, { program, network: env.NETWORK || 'devnet', relayer: relayer.address, minFee: MIN_FEE.toString() })
    if (req.method === 'GET' && url.pathname.startsWith('/vault/')) return reply(200, await vaultInfo(b64(decodeURIComponent(url.pathname.slice(7)))))
    if (req.method !== 'POST') return reply(404, { error: 'not found' })
    let raw = ''
    for await (const c of req) { raw += c; if (raw.length > 16_384) throw new Refused('request too large') }
    const body = JSON.parse(raw || '{}')
    if (url.pathname === '/vault') return reply(200, await serial(() => makeVault(b64(body.publicKey))))
    if (url.pathname === '/order') return reply(200, await serial(() => relay(b64(body.order), b64(body.signature))))
    return reply(404, { error: 'not found' })
  } catch (e) {
    reply(e instanceof Refused || e instanceof SyntaxError ? 400 : 500, { error: e.message })
  }
})
// ---- Board watcher: the fallback executor ----
const WAIT = Number(env.WAIT || 120)
const done = new Set()
// A refusal is final unless the order is simply waiting for an earlier one.
const settled = e => {
  const m = e.message.match(/expects order number (\d+), this is (\d+)/)
  if (m) return BigInt(m[2]) < BigInt(m[1])
  return true
}
async function watchBoard() {
  try {
    const now = Math.floor(Date.now() / 1000)
    const posts = (await readBoard({ url: env.BOARD_URL || EDGENET, limit: 100 })).filter(p => !done.has(p.tx) && p.time && now - p.time >= WAIT)
    posts.sort((a, b) => a.time - b.time)
    for (const p of posts) {
      const o = decodeOrder(p.order)
      if (!o.domainOk || o.network !== network || o.program !== program) { done.add(p.tx); continue }
      try {
        const r = await serial(() => relay(p.order, p.signature))
        done.add(p.tx)
        console.log(`board order #${o.number} for ${o.vault} executed after ${now - p.time}s: ${r.signature}`)
      } catch (e) {
        if (e instanceof Refused && settled(e)) done.add(p.tx)
      }
    }
  } catch (e) { console.error('board watch:', e.message) }
  setTimeout(watchBoard, 15_000)
}
if (env.BOARD_WATCH !== '0') watchBoard()

server.listen(PORT, () => console.log(`Brainblox open relayer on :${PORT} · program ${program} · ${env.NETWORK || 'devnet'} · relayer ${relayer.address} · min fee ${MIN_FEE} lamports · board fallback after ${env.BOARD_WATCH === '0' ? 'off' : WAIT + 's'}`))
