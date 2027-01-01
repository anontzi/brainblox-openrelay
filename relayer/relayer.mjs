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
//      SWAPS=1 (or DEVNET_/MAINNET_SWAPS), for a program that reads version 3 orders: making a vault also makes its USDC
//      account, /vault/:publicKey shows its USDC, and version 3 orders (send USDC, swaps, a close that empties USDC) run.
//      Swaps on mainnet go through Jupiter's public Router API (JUPITER_API_KEY optional); on devnet through the test
//      swap program at a fixed rate.
// HTTP, per network (/mainnet/... or /devnet/...; without a prefix it means mainnet, or the only network set up):
//   GET  /<net>/health            program, network, relayer address, minimum fee
//   GET  /<net>/vault/:publicKey  vault address, state, next order number, balance and the deposit it needs (public key as base64)
//   POST /<net>/vault  {publicKey}            make the vault once its address holds enough SOL for its rent (base64)
//   POST /<net>/order  {order, signature}     check, simulate and send a signed order (base64)
//   GET  /health                  every network this relayer serves
// V3_URL (optional): the address of a BloxVault Gate (v3) relayer. Requests under /v3/ are passed on to it, so one public
// address serves both. This relayer only forwards them: it signs nothing for v3 and holds no v3 key.
// Yard: it also watches the open yard on Edgenet (one yard for both networks; every order carries its network).
// An order nobody has executed within WAIT seconds (default 120) is executed on its own network by this relayer.
// YARD_WATCH=0 turns this off; YARD_URL sets the Edgenet RPC.
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { makeStats } from './stats.mjs'
import {
  createSolanaRpc, createKeyPairSignerFromBytes, address, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageConfig, appendTransactionMessageInstructions,
  signTransactionMessageWithSigners, getBase64EncodedWireTransaction, getSignatureFromTransaction,
} from '@solana/kit'
import { readYard, EDGENET } from '../sdk/yard.mjs'
import { decodeOrder, executeIx, createVaultIxs, vaultFor, vaultState, burnPart, v3Part, tokenAccountFor, createTokenAccountIx, NETWORK, KIND, INPUT, TOKENS, TOKEN_PROGRAM, ORDER_LENS, SIGNATURE_LEN, PUBLIC_KEY_LEN, VAULT_LEN, MAX_PER_ORDER, MAX_USDC_PER_ORDER } from '../sdk/order.mjs'
import { jupiterBuild, testRoute, devnetQuote, swapMints, buyerAccountIxs, JUPITER_API } from '../sdk/route.mjs'

const env = process.env
const MIN_FEE = BigInt(env.MIN_FEE || 10000)
const PORT = Number(env.PORT || 8787)
// An order with its ML-DSA-44 check uses about 275k compute units; locking a key (preparing it) uses more.
const CU_ORDER = 600_000, CU_VAULT = 1_400_000, CU_SWAP = 1_400_000
// A swap loads Jupiter and the exchanges on its route (programs of a few MB each), so it may load up to Solana's 64 MiB.
const LOADED = 4 * 1024 * 1024, LOADED_SWAP = 64 * 1024 * 1024

const json = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x)
const b64 = s => new Uint8Array(Buffer.from(String(s || ''), 'base64'))
class Refused extends Error {}

const ERRORS = { 1: 'bad instruction', 2: 'bad accounts', 3: 'wrong vault address', 4: 'vault already exists', 5: 'not a vault', 6: 'not a Brainblox order', 7: 'wrong network', 8: 'wrong program', 9: 'wrong vault', 10: 'unknown order kind', 11: 'wrong destination', 12: 'wrong order number', 13: 'expired', 14: 'bad signature', 15: 'not enough funds', 16: 'bad order', 18: 'wrong token accounts', 19: 'not enough tokens in the vault for its burn', 17: 'too big: at most 1 SOL or 100 USDC per order for now (a close: 1 SOL plus the vault rent, so send some out first)', 20: 'the swap route did something it may not', 21: 'the swap gives less than the signed minimum' }

// ---- Which networks this relayer serves ----
function configFor(name) {
  const P = name.toUpperCase() + '_'
  const legacy = (env.NETWORK || 'devnet') === name
  const pick = k => env[P + k] || (legacy ? env[k] : undefined)
  const rpcUrl = pick('RPC_URL'), programId = pick('PROGRAM_ID')
  const keyJson = pick('RELAYER_KEY_JSON') || (pick('RELAYER_KEY') && readFileSync(pick('RELAYER_KEY'), 'utf8'))
  if (!rpcUrl && !programId && !keyJson) return null
  if (!rpcUrl || !programId || !keyJson) { console.error(`${name}: set ${P}RPC_URL, ${P}PROGRAM_ID and ${P}RELAYER_KEY(_JSON)`); process.exit(1) }
  return { name, rpcUrl, programId, keyJson, burnMint: pick('BURN_MINT') || null, swaps: pick('SWAPS') === '1', statsWallet: pick('STATS_WALLET') || null }
}

async function makeNet({ name, rpcUrl, programId, keyJson, burnMint, swaps, statsWallet }) {
  const { usdc } = TOKENS[name]
  const rpc = createSolanaRpc(rpcUrl)
  const program = address(programId)
  const network = NETWORK[name]
  const relayer = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(keyJson)))

  async function accountData(a) {
    const { value } = await rpc.getAccountInfo(a, { encoding: 'base64' }).send()
    return value ? { data: b64(value.data[0]), lamports: value.lamports } : null
  }

  async function sendIxs(ixs, cu = CU_ORDER, onlySimulate = false) {
    const { value: blockhash } = await rpc.getLatestBlockhash().send()
    const msg = pipe(
      createTransactionMessage({ version: 1 }),
      m => setTransactionMessageFeePayerSigner(relayer, m),
      m => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      m => setTransactionMessageConfig({ computeUnitLimit: cu, loadedAccountsDataSizeLimit: cu === CU_SWAP ? LOADED_SWAP : LOADED }, m),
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
    if (onlySimulate) return { signature, simulated: true, units: sim.value.unitsConsumed?.toString() }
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
    if (swaps) {
      const usdcAccount = await tokenAccountFor(vault, usdc, TOKEN_PROGRAM)
      const held = await tokensIn(usdcAccount)
      Object.assign(info, { usdcMint: usdc, usdcAccount, usdc: held === null ? null : held.toString() })
    }
    return info
  }

  // The vault's token accounts (the burn token, and USDC when swaps are on), made once; the relayer pays their rent
  // and gets it back when the vault closes.
  async function makeTokenAccount(vault) {
    const ixs = [], out = {}
    if (burnMint) {
      const tokenProgram = await tokenProgramOf(burnMint)
      out.tokenAccount = await tokenAccountFor(vault, address(burnMint), tokenProgram)
      if (await tokensIn(out.tokenAccount) === null) ixs.push(createTokenAccountIx({ payer: relayer, owner: vault, mint: address(burnMint), account: out.tokenAccount, tokenProgram }))
    }
    if (swaps) {
      out.usdcAccount = await tokenAccountFor(vault, usdc, TOKEN_PROGRAM)
      if (await tokensIn(out.usdcAccount) === null) ixs.push(createTokenAccountIx({ payer: relayer, owner: vault, mint: usdc, account: out.usdcAccount, tokenProgram: TOKEN_PROGRAM }))
    }
    if (ixs.length) out.tokenAccountTx = (await sendIxs(ixs, 200_000)).signature
    return out
  }
  const needsTokenAccounts = info => (burnMint && info.tokens === null) || (swaps && info.usdc === null)

  async function makeVault(publicKey) {
    const info = await vaultInfo(publicKey)
    if (info.state === 'open') {
      // Made already: only its token account may still be missing.
      if (needsTokenAccounts(info)) return { vault: info.vault, ...(await makeTokenAccount(info.vault)) }
      throw new Refused('this vault is already made')
    }
    // The vault's rent comes from SOL already sent to its address, so a relayer only pays the transaction fee.
    if (BigInt(info.balance) < BigInt(info.rent)) throw new Refused(`send at least ${Number(info.rent) / 1e9} SOL to ${info.vault} first; it becomes the vault's refundable deposit`)
    const ixs = createVaultIxs({ program, payer: relayer, vault: info.vault, bump: info.bump, publicKey })
    const made = { vault: info.vault, ...(await sendIxs(ixs, CU_VAULT)) }
    return burnMint || swaps ? { ...made, ...(await makeTokenAccount(info.vault)) } : made
  }

  // A swap's route, built when the order runs (the order is signed without one). Refused while the price gives less
  // than the signed minimum: the yard watcher tries again until the order expires.
  async function routeFor(o, accounts, maxAccounts) {
    if (name === 'mainnet') {
      const { inMint, outMint } = swapMints(o)
      const b = await jupiterBuild({ inMint, outMint, amount: o.amount, taker: o.vault, destination: accounts.output, maxAccounts, apiKey: env.JUPITER_API_KEY })
      if (b.outAmount < o.minOut) throw new Refused(`price moved: the swap gives ${b.outAmount} now, the order asks at least ${o.minOut}`)
      return b.route
    }
    const out = devnetQuote({ input: o.input, amount: o.amount })
    if (out < o.minOut) throw new Refused(`price moved: the swap gives ${out} now, the order asks at least ${o.minOut}`)
    return (await testRoute({ order: o, input: accounts.input, output: accounts.output, out })).route
  }
  async function outTokenProgram(o) {
    return o.outMint ? await tokenProgramOf(o.outMint) : TOKEN_PROGRAM
  }

  async function relay(order, signature, onlySimulate = false) {
    if (!Object.values(ORDER_LENS).includes(order.length) || signature.length !== SIGNATURE_LEN) throw new Refused('an order is 158, 238 or 279 bytes and its signature 2,420')
    const o = decodeOrder(order)
    if (!o.domainOk) throw new Refused('not a Brainblox order')
    if (o.network !== network) throw new Refused(`this order is for another network, not ${name}`)
    if (o.program !== program) throw new Refused('this order is for another program')
    if (o.version === 3 && !swaps) throw new Refused('this relayer does not run version 3 orders on ' + name)
    if (![KIND.sendSol, KIND.closeVault, KIND.sendUsdc, KIND.swap].includes(o.kind)) throw new Refused('unknown order kind')
    const solOut = (o.kind === KIND.sendSol || (o.kind === KIND.swap && o.input === INPUT.sol)) ? o.amount + o.fee + o.platformFee : o.fee + o.platformFee
    if (o.kind !== KIND.closeVault && solOut > MAX_PER_ORDER) throw new Refused('an order takes at most 1 SOL (amount and fee together) for now')
    if (o.input === INPUT.usdc && o.amount + o.tokenFee > MAX_USDC_PER_ORDER) throw new Refused('an order takes at most 100 USDC for now')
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
    const vaultUsdc = o.version === 3 ? (await tokensIn(await tokenAccountFor(o.vault, usdc, TOKEN_PROGRAM))) ?? 0n : 0n
    if ((o.kind === KIND.sendUsdc || (o.kind === KIND.swap && o.input === INPUT.usdc)) && vaultUsdc < o.amount + o.tokenFee) throw new Refused('the vault holds less USDC than this order sends')
    const build = async maxAccounts => {
      let route = null, buyer = []
      const tp = await outTokenProgram(o)
      if (o.kind === KIND.swap) {
        const where = await v3Part({ order: o, payer: relayer, route: { accounts: [], data: new Uint8Array(1) }, outTokenProgram: tp })
        route = await routeFor(o, where, maxAccounts)
        // Accounts the route needs from the vault that it cannot make itself (its own account for the token bought, Pump's volume account): the relayer makes them first.
        buyer = await buyerAccountIxs({ route, buyer: o.vault, payer: relayer, outMint: swapMints(o).outMint, outTokenProgram: tp, exists: async a => !!(await accountData(a)) })
      }
      const p = await v3Part({ order: o, payer: relayer, vaultUsdc, route, outTokenProgram: tp })
      return [...buyer, ...part.pre, ...p.pre, executeIx({ program, relayer, vault: o.vault, destination: o.destination, order, signature, token: part.token, extra: p.extra, routeData: p.routeData })]
    }
    if (o.kind !== KIND.swap) return sendIxs(await build(), CU_ORDER, onlySimulate)
    // A swap route has to fit one transaction (4,096 bytes, no lookup tables inside a program call): ask for fewer accounts until it does.
    let last
    for (const maxAccounts of [24, 18, 14, 10]) {
      try { return await sendIxs(await build(maxAccounts), CU_SWAP, onlySimulate) } catch (e) {
        last = e
        if (e instanceof Refused || !/too large|exceed|size/i.test(e.message)) throw e
      }
    }
    throw new Refused('no swap route small enough for one transaction right now: ' + last.message)
  }

  // One transaction at a time per network, so two orders for the same vault never race.
  let queue = Promise.resolve()
  const serial = fn => (queue = queue.then(fn, fn))
  const health = () => ({ program, network: name, relayer: relayer.address, minFee: MIN_FEE.toString(), ...(burnMint && { burnMint }), ...(swaps && { swaps: true, usdc }) })
  // For pages: browsers may not call the public mainnet RPC (it answers "Access forbidden") and Jupiter's API wants a
  // key, so pages reach both through the relayer. The RPC pass-through takes only the methods the pages use; the
  // relayer signs nothing for it.
  async function rpcPass(body) {
    if (!body || Array.isArray(body) || !PAGE_RPC_METHODS.has(body.method)) throw new Refused('that RPC method is not offered here')
    const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, method: body.method, params: body.params ?? [] }) })
    return r.json()
  }
  const QUOTE_KEYS = ['inputMint', 'outputMint', 'amount', 'taker', 'slippageBps', 'maxAccounts', 'wrapAndUnwrapSol', 'transactionVersion', 'destinationTokenAccount']
  async function quote(params) {
    if (name !== 'mainnet') throw new Refused('quotes are for mainnet')
    const q = new URLSearchParams()
    for (const k of QUOTE_KEYS) if (params.get(k) != null) q.set(k, params.get(k))
    const r = await fetch(`${JUPITER_API}/build?${q}`, env.JUPITER_API_KEY ? { headers: { 'x-api-key': env.JUPITER_API_KEY } } : {})
    const j = await r.json().catch(() => ({}))
    if (!r.ok || j.outAmount == null) throw new Refused(j.error || j.message || 'Jupiter has no route for this right now.')
    return j   // Jupiter's own answer (outAmount, slippageBps, swapInstruction); the page or executor checks it
  }
  // Burn and buyback totals for pages (see stats.mjs); only when the network burns a token.
  const stats = burnMint && env.STATS !== '0' ? makeStats({ name, rpcUrl, program, mint: burnMint, wallet: statsWallet, every: Number(env.STATS_EVERY || 300), file: env.STATS_FILE || null }) : null
  return { name, network, program, relayer, vaultInfo, makeVault, relay, serial, health, rpcPass, quote, stats }
}

const PAGE_RPC_METHODS = new Set(['getAccountInfo', 'getMultipleAccounts', 'getBalance', 'getTokenSupply', 'getTokenAccountsByOwner',
  'getTokenAccountBalance', 'getSignaturesForAddress', 'getTransaction', 'getLatestBlockhash', 'getSignatureStatuses', 'simulateTransaction', 'sendTransaction'])
const nets = {}
for (const name of ['devnet', 'mainnet']) { const c = configFor(name); if (c) nets[name] = await makeNet(c) }
if (!Object.keys(nets).length) { console.error('set RPC_URL, PROGRAM_ID, NETWORK and RELAYER_KEY(_JSON), or the DEVNET_/MAINNET_ versions'); process.exit(1) }
const fallback = nets.mainnet ? 'mainnet' : Object.keys(nets)[0]   // a path without /mainnet or /devnet means mainnet

const V3_URL = (env.V3_URL || '').replace(/\/+$/, '')
// Passes /v3/... to the v3 relayer and hands its answer back unchanged. A v3 order waits for its confirmation (up to
// about a minute), so the time limit is generous.
async function passV3(req, res, raw) {
  const r = await fetch(V3_URL + req.url.slice(3), {
    method: req.method, body: req.method === 'POST' ? raw : undefined,
    headers: req.method === 'POST' ? { 'content-type': 'application/json' } : {}, signal: AbortSignal.timeout(120_000),
  })
  res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json', 'access-control-allow-origin': '*' })
  res.end(Buffer.from(await r.arrayBuffer()))
}
const readBody = async req => {
  let raw = ''
  for await (const c of req) { raw += c; if (raw.length > 16_384) throw new Refused('request too large') }
  return raw
}

const server = http.createServer(async (req, res) => {
  const reply = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': req.headers['access-control-request-headers'] || 'content-type', 'access-control-max-age': '600' })
    res.end(json(body))
  }
  if (req.method === 'OPTIONS') return reply(204, {})
  try {
    const url = new URL(req.url, 'http://x')
    if (req.method === 'GET' && url.pathname === '/health') return reply(200, { ...nets[fallback].health(), networks: Object.fromEntries(Object.values(nets).map(n => [n.name, n.health()])) })
    if (V3_URL && req.url.startsWith('/v3/')) {
      const raw = req.method === 'POST' ? await readBody(req) : ''
      try { return await passV3(req, res, raw) } catch (e) { console.error('v3 relayer:', e.message); return reply(502, { error: 'the v3 relayer is not reachable right now' }) }
    }
    // /mainnet/... or /devnet/... picks the network; a path without one means mainnet (or the only network set up).
    const m = url.pathname.match(/^\/(devnet|mainnet)(\/.*)$/)
    const name = m ? m[1] : fallback, path = m ? m[2] : url.pathname
    const net = nets[name]
    if (!net) return reply(503, { error: `${name} is not set up on this relayer yet` })
    if (req.method === 'GET' && path === '/health') return reply(200, net.health())
    if (req.method === 'GET' && path === '/stats') return net.stats ? reply(200, net.stats()) : reply(404, { error: 'no stats on this network' })
    if (req.method === 'GET' && path === '/quote') return reply(200, await net.quote(url.searchParams))
    if (req.method === 'GET' && path.startsWith('/vault/')) return reply(200, await net.vaultInfo(b64(decodeURIComponent(path.slice(7)))))
    if (req.method !== 'POST') return reply(404, { error: 'not found' })
    const raw = await readBody(req)
    const body = JSON.parse(raw || '{}')
    if (path === '/vault') return reply(200, await net.serial(() => net.makeVault(b64(body.publicKey))))
    if (path === '/rpc') return reply(200, await net.rpcPass(body))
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
  if (/^price moved/.test(e.message) || /less than the signed minimum/.test(e.message)) return false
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
