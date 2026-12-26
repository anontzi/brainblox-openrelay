// Brainblox open relayer: anyone can run one. It takes orders signed offline with ML-DSA-44, checks them,
// simulates them, and sends them as v1 transactions, paying Solana's Ed25519 fee from its own key.
// It never holds anyone's funds: the program pays it the fee written in each order.
// One relayer can serve devnet and mainnet at once, each with its own RPC, program and key.
//
//   RPC_URL=https://api.devnet.solana.com PROGRAM_ID=<id> NETWORK=devnet RELAYER_KEY=relayer.json node relayer/relayer.mjs
//
// Env, one network (the simple way): RPC_URL, PROGRAM_ID, NETWORK (devnet|mainnet), RELAYER_KEY (path to a 64-byte keypair
//      JSON) or RELAYER_KEY_JSON (the same JSON array as text, for hosts where secrets are environment variables).
//      Each network can also be set with its own prefix, so one relayer serves both: DEVNET_RPC_URL, DEVNET_PROGRAM_ID,
//      DEVNET_RELAYER_KEY(_JSON) and MAINNET_RPC_URL, MAINNET_PROGRAM_ID, MAINNET_RELAYER_KEY(_JSON).
//      PORT (default 8787), MIN_FEE (lamports an order must pay, default 10000).
//      BURN_MINT (or DEVNET_/MAINNET_BURN_MINT), optional: the token the vaults of your app burn per order. When set,
//      making a vault also makes the vault's token account for it (the relayer pays that account's rent), and
//      /vault/:publicKey shows how many of those tokens the vault holds.
// HTTP, per network (/devnet/... or /mainnet/...; without a prefix it means devnet, or the only network set up):
//   GET  /<net>/health            program, network, relayer address, minimum fee
//   GET  /<net>/vault/:publicKey  vault address, state, next order number, balance and the deposit it needs (public key as base64)
//   POST /<net>/vault  {publicKey}            make the vault once its address holds enough SOL for its rent (base64)
//   POST /<net>/order  {order, signature}     check, simulate and send a signed order (base64)
//   GET  /health                  every network this relayer serves
// Yard: it also watches the open yard on Edgenet (one yard for both networks; every order carries its network).
// An order nobody has executed within WAIT seconds (default 120) is executed on its own network by this relayer.
// YARD_WATCH=0 turns this off; YARD_URL sets the Edgenet RPC.
import http from 'node:http'
import { readFileSync } from 'node:fs'
import {
  createSolanaRpc, createKeyPairSignerFromBytes, address, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageConfig, appendTransactionMessageInstructions,
  signTransactionMessageWithSigners, getBase64EncodedWireTransaction, getSignatureFromTransaction,
} from '@solana/kit'
import { readYard, EDGENET } from '../sdk/yard.mjs'
import { decodeOrder, executeIx, createVaultIxs, vaultFor, vaultState, burnPart, tokenAccountFor, createTokenAccountIx, NETWORK, KIND, ORDER_LENS, SIGNATURE_LEN, PUBLIC_KEY_LEN, VAULT_LEN, MAX_PER_ORDER } from '../sdk/order.mjs'

const env = process.env
const MIN_FEE = BigInt(env.MIN_FEE || 10000)
const PORT = Number(env.PORT || 8787)
// An order with its ML-DSA-44 check uses about 275k compute units; locking a key (preparing it) uses more.
const CU_ORDER = 600_000, CU_VAULT = 1_400_000

const json = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x)
const b64 = s => new Uint8Array(Buffer.from(String(s || ''), 'base64'))
class Refused extends Error {}

const ERRORS = { 1: 'bad instruction', 2: 'bad accounts', 3: 'wrong vault address', 4: 'vault already exists', 5: 'not a vault', 6: 'not a Brainblox order', 7: 'wrong network', 8: 'wrong program', 9: 'wrong vault', 10: 'unknown order kind', 11: 'wrong destination', 12: 'wrong order number', 13: 'expired', 14: 'bad signature', 15: 'not enough funds', 16: 'bad order', 18: 'wrong token accounts', 19: 'not enough tokens in the vault for its burn', 17: 'too big: at most 1 SOL per order for now (a close: 1 SOL plus the vault rent, so send some out first)' }

// ---- Which networks this relayer serves ----
function configFor(name) {
  const P = name.toUpperCase() + '_'
  const legacy = (env.NETWORK || 'devnet') === name
  const pick = k => env[P + k] || (legacy ? env[k] : undefined)
  const rpcUrl = pick('RPC_URL'), programId = pick('PROGRAM_ID')
  const keyJson = pick('RELAYER_KEY_JSON') || (pick('RELAYER_KEY') && readFileSync(pick('RELAYER_KEY'), 'utf8'))
  if (!rpcUrl && !programId && !keyJson) return null
  if (!rpcUrl || !programId || !keyJson) { console.error(`${name}: set ${P}RPC_URL, ${P}PROGRAM_ID and ${P}RELAYER_KEY(_JSON)`); process.exit(1) }
  return { name, rpcUrl, programId, keyJson, burnMint: pick('BURN_MINT') || null }
}

async function makeNet({ name, rpcUrl, programId, keyJson, burnMint }) {
  const rpc = createSolanaRpc(rpcUrl)
  const program = address(programId)
  const network = NETWORK[name]
  const relayer = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(keyJson)))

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
      m => setTransactionMessageConfig({ computeUnitLimit: cu, loadedAccountsDataSizeLimit: 4 * 1024 * 1024 }, m),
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

  // The token program that owns a mint (Token or Token-2022), read once per mint.
  const owners = {}
  async function tokenProgramOf(mint) {
    if (!owners[mint]) {
      const { value } = await rpc.getAccountInfo(address(mint), { encoding: 'base64' }).send()
      if (!value) throw new Refused('the burn token does not exist on ' + name)
      owners[mint] = value.owner
    }
    return owners[mint]
  }
  async function tokensIn(account) {
    const { value } = await rpc.getAccountInfo(account, { encoding: 'base64' }).send()
    if (!value) return null
    return new DataView(b64(value.data[0]).buffer).getBigUint64(64, true)
  }

  async function vaultInfo(publicKey) {
    if (publicKey.length !== PUBLIC_KEY_LEN) throw new Refused('an ML-DSA-44 public key is 1,312 bytes')
    const { vault, bump } = await vaultFor(program, publicKey)
    const acc = await accountData(vault)
    const st = vaultState(acc?.data)
    const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(st.size || VAULT_LEN)).send()
    const info = { vault, bump, ...st, next: st.next?.toString(), balance: (acc?.lamports ?? 0n).toString(), rent: rent.toString() }
    if (burnMint) {
      const tokenAccount = await tokenAccountFor(vault, address(burnMint), await tokenProgramOf(burnMint))
      const held = await tokensIn(tokenAccount)
      Object.assign(info, { burnMint, tokenAccount, tokens: held === null ? null : held.toString() })
    }
    return info
  }

  // The vault's token account for the burn token, made once; the relayer pays its rent.
  async function makeTokenAccount(vault) {
    const tokenProgram = await tokenProgramOf(burnMint)
    const account = await tokenAccountFor(vault, address(burnMint), tokenProgram)
    if (await tokensIn(account) !== null) return { tokenAccount: account }
    const r = await sendIxs([createTokenAccountIx({ payer: relayer, owner: vault, mint: address(burnMint), account, tokenProgram })], 100_000)
    return { tokenAccount: account, tokenAccountTx: r.signature }
  }

  async function makeVault(publicKey) {
    const info = await vaultInfo(publicKey)
    if (info.state === 'open') {
      // Made already: only its token account may still be missing.
      if (burnMint && info.tokens === null) return { vault: info.vault, ...(await makeTokenAccount(info.vault)) }
      throw new Refused('this vault is already made')
    }
    // The vault's rent comes from SOL already sent to its address, so a relayer only pays the transaction fee.
    if (BigInt(info.balance) < BigInt(info.rent)) throw new Refused(`send at least ${Number(info.rent) / 1e9} SOL to ${info.vault} first; it becomes the vault's refundable deposit`)
    const ixs = createVaultIxs({ program, payer: relayer, vault: info.vault, bump: info.bump, publicKey })
    const made = { vault: info.vault, ...(await sendIxs(ixs, CU_VAULT)) }
    return burnMint ? { ...made, ...(await makeTokenAccount(info.vault)) } : made
  }

  async function relay(order, signature) {
    if (!Object.values(ORDER_LENS).includes(order.length) || signature.length !== SIGNATURE_LEN) throw new Refused('an order is 158 or 238 bytes and its signature 2,420')
    const o = decodeOrder(order)
    if (!o.domainOk) throw new Refused('not a Brainblox order')
    if (o.network !== network) throw new Refused(`this order is for another network, not ${name}`)
    if (o.program !== program) throw new Refused('this order is for another program')
    if (![KIND.sendSol, KIND.closeVault].includes(o.kind)) throw new Refused('unknown order kind')
    if (o.kind === KIND.sendSol && o.amount + o.fee + o.platformFee > MAX_PER_ORDER) throw new Refused('an order takes at most 1 SOL (amount and fee together) for now')
    if (o.fee < MIN_FEE) throw new Refused(`this relayer asks at least ${MIN_FEE} lamports per order`)
    if (o.expires < BigInt(Math.floor(Date.now() / 1000))) throw new Refused('this order has expired')
    const st = vaultState((await accountData(o.vault))?.data)
    if (st.state !== 'open') throw new Refused('the vault is not open')
    if (st.next !== o.number) throw new Refused(`the vault expects order number ${st.next}, this is ${o.number}`)
    let part = { token: null, pre: [] }
    if (o.burn > 0n) {
      const tokenProgram = await tokenProgramOf(o.burnMint)
      const held = await tokensIn(await tokenAccountFor(o.vault, o.burnMint, tokenProgram))
      if (held === null || held < o.burn) throw new Refused('the vault holds fewer tokens than this order burns: top it up first')
      part = await burnPart({ order: o, tokenProgram, vaultTokens: held, payer: relayer })
    }
    return sendIxs([...part.pre, executeIx({ program, relayer, vault: o.vault, destination: o.destination, order, signature, token: part.token })])
  }

  // One transaction at a time per network, so two orders for the same vault never race.
  let queue = Promise.resolve()
  const serial = fn => (queue = queue.then(fn, fn))
  const health = () => ({ program, network: name, relayer: relayer.address, minFee: MIN_FEE.toString(), ...(burnMint && { burnMint }) })
  return { name, network, program, relayer, vaultInfo, makeVault, relay, serial, health }
}

const nets = {}
for (const name of ['devnet', 'mainnet']) { const c = configFor(name); if (c) nets[name] = await makeNet(c) }
if (!Object.keys(nets).length) { console.error('set RPC_URL, PROGRAM_ID, NETWORK and RELAYER_KEY(_JSON), or the DEVNET_/MAINNET_ versions'); process.exit(1) }
const fallback = nets.devnet ? 'devnet' : Object.keys(nets)[0]

const server = http.createServer(async (req, res) => {
  const reply = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' })
    res.end(json(body))
  }
  if (req.method === 'OPTIONS') return reply(204, {})
  try {
    const url = new URL(req.url, 'http://x')
    if (req.method === 'GET' && url.pathname === '/health') return reply(200, { ...nets[fallback].health(), networks: Object.fromEntries(Object.values(nets).map(n => [n.name, n.health()])) })
    // /devnet/... or /mainnet/... picks the network; a path without one means the fallback network.
    const m = url.pathname.match(/^\/(devnet|mainnet)(\/.*)$/)
    const name = m ? m[1] : fallback, path = m ? m[2] : url.pathname
    const net = nets[name]
    if (!net) return reply(503, { error: `${name} is not set up on this relayer yet` })
    if (req.method === 'GET' && path === '/health') return reply(200, net.health())
    if (req.method === 'GET' && path.startsWith('/vault/')) return reply(200, await net.vaultInfo(b64(decodeURIComponent(path.slice(7)))))
    if (req.method !== 'POST') return reply(404, { error: 'not found' })
    let raw = ''
    for await (const c of req) { raw += c; if (raw.length > 16_384) throw new Refused('request too large') }
    const body = JSON.parse(raw || '{}')
    if (path === '/vault') return reply(200, await net.serial(() => net.makeVault(b64(body.publicKey))))
    if (path === '/order') return reply(200, await net.serial(() => net.relay(b64(body.order), b64(body.signature))))
    return reply(404, { error: 'not found' })
  } catch (e) {
    reply(e instanceof Refused || e instanceof SyntaxError ? 400 : 500, { error: e.message })
  }
})

// ---- Yard watcher: the fallback executor, for every network this relayer serves ----
const WAIT = Number(env.WAIT || 120)
const done = new Set()
// A refusal is final unless the order is simply waiting for an earlier one.
const settled = e => {
  const m = e.message.match(/expects order number (\d+), this is (\d+)/)
  if (m) return BigInt(m[2]) < BigInt(m[1])
  return true
}
async function watchYard() {
  try {
    const now = Math.floor(Date.now() / 1000)
    const posts = (await readYard({ url: env.YARD_URL || EDGENET, limit: 100 })).filter(p => !done.has(p.tx) && p.time && now - p.time >= WAIT)
    posts.sort((a, b) => a.time - b.time)
    for (const p of posts) {
      const o = decodeOrder(p.order)
      const net = Object.values(nets).find(n => n.network === o.network)
      if (!o.domainOk || !net || o.program !== net.program) { done.add(p.tx); continue }
      try {
        const r = await net.serial(() => net.relay(p.order, p.signature))
        done.add(p.tx)
        console.log(`${net.name}: yard order #${o.number} for ${o.vault} executed after ${now - p.time}s: ${r.signature}`)
      } catch (e) {
        if (e instanceof Refused && settled(e)) done.add(p.tx)
      }
    }
  } catch (e) { console.error('yard watch:', e.message) }
  setTimeout(watchYard, 15_000)
}
if (env.YARD_WATCH !== '0') watchYard()

server.listen(PORT, () => {
  for (const n of Object.values(nets)) console.log(`${n.name}: program ${n.program} · relayer ${n.relayer.address}`)
  console.log(`Brainblox open relayer on :${PORT} · ${Object.keys(nets).join(' + ')} · min fee ${MIN_FEE} lamports · yard fallback after ${env.YARD_WATCH === '0' ? 'off' : WAIT + 's'}`)
})
