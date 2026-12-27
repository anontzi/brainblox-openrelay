// The open relay page: lists signed orders from the Edgenet yard and lets anyone execute one with their
// own wallet. The wallet pays Solana's fee; the Brainblox program checks the ML-DSA-44 signature and pays
// the executor the fee written in the order. Built into app.bundle.js by tools/build-web.mjs.
import {
  createSolanaRpc, address, pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, compileTransaction, getTransactionEncoder, getBase64EncodedWireTransaction,
  getTransactionDecoder, getSignatureFromTransaction,
} from '@solana/kit'
import { getWallets } from '@wallet-standard/app'
import { decodeOrder, executeIx, vaultState, burnPart, v3Part, tokenAccountFor, NETWORK, KIND, INPUT, TOKENS, TOKEN_PROGRAM } from '../sdk/order.mjs'
import { jupiterBuild, testRoute, devnetQuote, swapMints, buyerAccountIxs } from '../sdk/route.mjs'
import { readYard, EDGENET } from '../sdk/yard.mjs'
import { NETWORKS } from './config.js'

const $ = s => document.querySelector(s)
const q = new URLSearchParams(location.search)
// ?rpc=, ?program= and ?yard= are for testing on your own machine only. On the live page a link could otherwise
// point the Execute button at someone else's program (and your wallet would sign for it), so they are ignored there.
const LOCAL_PAGE = location.protocol === 'file:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)
const testParam = k => (LOCAL_PAGE ? q.get(k) : null)
const SOL = 1e9
const ERRORS = { 3: 'wrong vault address', 4: 'vault already exists', 5: 'not a vault', 6: 'not a Brainblox order', 7: 'wrong network', 8: 'wrong program', 9: 'wrong vault', 10: 'unknown order kind', 11: 'wrong destination', 12: 'already done, or not its turn yet', 13: 'expired', 14: 'bad signature', 15: 'not enough SOL in the vault', 16: 'bad order', 18: 'wrong token accounts', 19: 'the vault holds fewer tokens than this order burns', 17: 'too big: at most 1 SOL or 100 USDC per order for now (a close: 1 SOL plus the vault rent, so send some out first)', 20: 'the swap route did something it may not', 21: 'the swap gives less than the signed minimum now' }

let net = q.get('network') in NETWORKS ? q.get('network') : 'mainnet'
const yardUrl = testParam('yard') || EDGENET
let wallet = null, account = null, orders = [], busy = false
const cfg = () => ({ ...NETWORKS[net], ...(testParam('rpc') && { rpc: testParam('rpc') }), ...(testParam('program') && { program: testParam('program') }) })
const rpc = () => createSolanaRpc(cfg().rpc)
// Jupiter's API wants a key and the public mainnet RPC refuses browsers, so this page asks both through the official
// relayer (it holds a Helius RPC and the Jupiter key). The relayer only passes reads and your own signed transaction on.
const viaRelayer = (url, init) => cfg().relayer ? fetch(`${cfg().relayer}/quote?${String(url).split('?')[1]}`, init) : fetch(url, init)
const short = a => a.slice(0, 4) + '…' + a.slice(-4)
const sol = l => (Number(l) / SOL).toLocaleString('en', { maximumFractionDigits: 9 })
const link = (kind, id) => `https://explorer.solana.com/${kind}/${id}${cfg().explorer || ''}`
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const json = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x)

function until(sec) {
  const s = Number(sec) - Math.floor(Date.now() / 1000)
  if (s <= 0) return 'expired'
  if (s < 3600) return `${Math.ceil(s / 60)} min left`
  if (s < 86400) return `${Math.floor(s / 3600)} h left`
  return `${Math.floor(s / 86400)} days left`
}

// ---- wallets: only those that can sign v1 transactions (an order is 2,579 bytes, too big for older formats) can
// connect. Other Solana wallets are shown greyed out, so their users see why (Phantom announces legacy and v0 only).
const signsV1 = w => [...(w.features['solana:signTransaction']?.supportedTransactionVersions || [])].map(String).includes('1')
// One entry per wallet name: a wallet can register more than once (Backpack registers itself twice, and may add v1
// after its first registration), so the entry that signs v1 wins.
function solanaWallets() {
  const byName = new Map()
  for (const w of getWallets().get()) {
    if (!w.features['solana:signTransaction'] || !w.features['standard:connect']) continue
    const had = byName.get(w.name)
    if (!had || (!signsV1(had) && signsV1(w))) byName.set(w.name, w)
  }
  return [...byName.values()]
}
// Wallets can change their features after registering: draw the list again when one does.
const watched = new WeakSet()
function watchWallets() {
  for (const w of getWallets().get()) {
    if (watched.has(w) || !w.features['standard:events']) continue
    watched.add(w)
    try { w.features['standard:events'].on('change', () => !account && renderWallet()) } catch {}
  }
}
function renderWallet() {
  watchWallets()
  const box = $('#wallet')
  const note = $('#walletnote'); if (note) note.hidden = !!account   // the boxed note under the wallet buttons
  if (account) { box.innerHTML = `<span class="pill ok">${esc(wallet.name)} · ${short(account.address)}</span><button id="dis" class="ghost">Disconnect</button>`; $('#dis').onclick = () => { wallet = account = null; renderWallet(); render() }; return }
  const all = solanaWallets(), ok = all.filter(signsV1), not = all.filter(w => !signsV1(w))
  console.info('[open relay] wallets:', getWallets().get().map(w => `${w.name} ${JSON.stringify(w.features['solana:signTransaction']?.supportedTransactionVersions ?? null)}`).join(' · '))
  box.innerHTML = ok.map((w, i) => `<button class="go" data-w="${i}"><img src="${esc(w.icon)}" alt="">Connect ${esc(w.name)}</button>`).join('')
    + not.map(w => `<button class="go" disabled title="${esc(w.name)} can't sign v1 transactions yet"><img src="${esc(w.icon)}" alt="">${esc(w.name)} can't sign v1 yet</button>`).join('')

  box.querySelectorAll('[data-w]').forEach(b => b.onclick = async () => {
    const w = ok[Number(b.dataset.w)]
    try { const { accounts } = await w.features['standard:connect'].connect(); wallet = w; account = accounts[0]; renderWallet(); render() } catch (e) { toast('Not connected: ' + e.message) }
  })
}
getWallets().on('register', () => !account && renderWallet())
setTimeout(() => !account && renderWallet(), 1500)   // a wallet that finished loading late

// ---- orders
async function load() {
  const c = cfg()
  $('#net').innerHTML = Object.entries(NETWORKS).map(([k, v]) => `<button class="tab ${k === net ? 'on' : ''}" data-n="${k}">${v.label}</button>`).join('')
  $('#net').querySelectorAll('[data-n]').forEach(b => b.onclick = () => { net = b.dataset.n; history.replaceState(null, '', '?' + new URLSearchParams({ ...Object.fromEntries(q), network: net })); load() })
  if (!c.program) { orders = []; $('#prog').innerHTML = `The Brainblox open relay program is not on ${c.label} yet.`; render(); return }
  $('#prog').innerHTML = `Program <a href="${link('address', c.program)}" target="_blank" rel="noopener">${short(c.program)}</a> on ${c.label}`
  $('#list').innerHTML = '<p class="muted">Reading the yard on Edgenet…</p>'
  try {
    const posts = await readYard({ url: yardUrl })
    const seen = new Set(), mine = []
    for (const p of posts) {
      const o = decodeOrder(p.order)
      const id = `${o.vault}:${o.number}`
      if (!o.domainOk || o.network !== NETWORK[net] || o.program !== c.program || seen.has(id)) continue
      seen.add(id); mine.push({ ...p, o })
    }
    // the vaults' state on the network: is it this order's turn?
    const vaults = [...new Set(mine.map(m => m.o.vault))]
    const state = {}
    for (let i = 0; i < vaults.length; i += 100) {
      const { value } = await rpc().getMultipleAccounts(vaults.slice(i, i + 100).map(address), { encoding: 'base64' }).send()
      value.forEach((a, k) => state[vaults[i + k]] = { ...vaultState(a ? Uint8Array.from(atob(a.data[0]), ch => ch.charCodeAt(0)) : null), lamports: BigInt(a?.lamports ?? 0) })
    }
    // the tokens orders burn: who owns each mint (Token or Token-2022) and its decimals, for showing and executing
    const mints = [...new Set([...mine.filter(m => m.o.burn > 0n).map(m => m.o.burnMint), ...mine.filter(m => m.o.outMint).map(m => m.o.outMint)])]
    if (mints.length) {
      const { value } = await rpc().getMultipleAccounts(mints.map(address), { encoding: 'base64' }).send()
      value.forEach((a, k) => a && (tokens[mints[k]] = { program: a.owner, decimals: Uint8Array.from(atob(a.data[0]), ch => ch.charCodeAt(0))[44] }))
    }
    const now = BigInt(Math.floor(Date.now() / 1000))
    orders = mine.map(m => {
      const v = state[m.o.vault]
      const status = v.state !== 'open' ? (v.state === 'closed' && v.next > m.o.number ? 'done' : 'no vault')
        : v.next > m.o.number ? 'done' : m.o.expires < now ? 'expired' : v.next < m.o.number ? 'waiting' : 'ready'
      // a close order sends everything the vault holds, so it counts as that much
      const size = m.o.kind === KIND.closeVault ? v.lamports : m.o.amount
      return { ...m, status, size, big: v.lamports > 1_100_000_000n }
    })
    render()
  } catch (e) { $('#list').innerHTML = `<p class="bad">Could not read the yard: ${esc(e.message)}</p>` }
}

const tokens = {}
const usdcText = u => (Number(u) / 1e6).toLocaleString('en', { maximumFractionDigits: 6 })
const tokenName = mint => mint === TOKENS[net].usdc ? 'USDC' : `<a href="${link('address', mint)}" target="_blank" rel="noopener">${short(mint)}</a>`
const outText = (o, raw) => !o.outMint ? `${sol(raw)} SOL` : o.outMint === TOKENS[net].usdc ? `${usdcText(raw)} USDC` : `${tokens[o.outMint] ? (Number(raw) / 10 ** tokens[o.outMint].decimals).toLocaleString('en') : raw} of ${tokenName(o.outMint)}`
function whatText(m) {
  const o = m.o
  if (o.kind === KIND.closeVault) return `Close vault, send everything (${sol(m.size)} SOL${o.version === 3 ? ' and its USDC' : ''})`
  if (o.kind === KIND.sendUsdc) return `Send ${usdcText(o.amount)} USDC`
  if (o.kind === KIND.swap) return `Swap ${o.input === INPUT.usdc ? usdcText(o.amount) + ' USDC' : sol(o.amount) + ' SOL'} for at least ${outText(o, o.minOut)}${o.destination === o.vault ? ', into the vault' : ''}`
  return `Send ${sol(o.amount)} SOL`
}
const burnText = o => { const t = tokens[o.burnMint]; return `burns ${t ? (Number(o.burn) / 10 ** t.decimals).toLocaleString('en') : o.burn} of <a href="${link('address', o.burnMint)}" target="_blank" rel="noopener">${short(o.burnMint)}</a>` }

const LABEL = { ready: 'Ready', waiting: 'Waiting for an earlier order', done: 'Executed', expired: 'Expired', 'no vault': 'Vault not found' }
const PENDING = new Set(['ready', 'waiting'])
const bySize = (a, b) => (b.size > a.size ? 1 : b.size < a.size ? -1 : 0)

function render() {
  // not executed yet first, biggest first; then executed; then expired or without a vault
  const pending = orders.filter(o => PENDING.has(o.status)).sort(bySize)
  const executed = orders.filter(o => o.status === 'done').sort(bySize).slice(0, 50)
  const other = orders.filter(o => !PENDING.has(o.status) && o.status !== 'done').sort(bySize).slice(0, 20)
  $('#count').textContent = `${orders.filter(o => o.status === 'ready').length} ready to execute`
  if (!orders.length) { $('#list').innerHTML = cfg().program ? '<p class="muted">No orders in the yard right now.</p>' : ''; return }
  const row = m => {
    const o = m.o, what = whatText(m)
    const btn = m.status === 'ready' ? `<button class="go exec" data-id="${o.vault}:${o.number}" ${account && !busy ? '' : 'disabled'}>${account ? `Execute, earn ${sol(o.fee)} SOL` : 'Connect a wallet to execute'}</button>` : ''
    return `<div class="card ${m.status}"><div class="top"><b>${what}</b><span class="tag ${m.status}">${LABEL[m.status]}</span></div>
      <div class="facts"><span>to <a href="${link('address', o.destination)}" target="_blank" rel="noopener">${short(o.destination)}</a></span><span>vault <a href="${link('address', o.vault)}" target="_blank" rel="noopener">${short(o.vault)}</a></span><span>order #${o.number}</span><span>fee ${sol(o.fee)} SOL${o.tokenFee > 0n ? ` + ${usdcText(o.tokenFee)} USDC` : ''}</span>${o.burn > 0n ? `<span>${burnText(o)}</span>` : ''}<span>${m.status === 'done' ? 'executed' : until(o.expires)}</span></div>
      ${m.big && PENDING.has(m.status) ? '<p class="big">This vault holds more than 1 SOL. The program is not audited yet: its owner should keep at most 1 SOL in it.</p>' : ''}
      <div class="act">${btn}<span class="res" id="r-${o.vault}-${o.number}"></span></div></div>`
  }
  $('#list').innerHTML = (pending.length ? pending.map(row).join('') : '<p class="muted">Nothing waiting to be executed right now.</p>')
    + (executed.length ? `<h3>Executed</h3>${executed.map(row).join('')}` : '')
    + (other.length ? `<h3>Expired</h3>${other.map(row).join('')}` : '')
  document.querySelectorAll('.exec').forEach(b => b.onclick = () => execute(orders.find(m => `${m.o.vault}:${m.o.number}` === b.dataset.id), b))
}

async function execute(m, btn) {
  if (busy || !account) return
  busy = true; btn.disabled = true
  const res = $(`#r-${m.o.vault}-${m.o.number}`)
  const say = (t, cls = '') => res.innerHTML = `<span class="${cls}">${t}</span>`
  try {
    const c = cfg(), me = address(account.address)
    // an order that burns a token also needs the vault's token account (and, for a close with tokens left, the destination's)
    let part = { token: null, pre: [] }
    if (m.o.burn > 0n) {
      const tokenProgram = tokens[m.o.burnMint]?.program
      if (!tokenProgram) throw new Error('could not read the token this order burns')
      const held = await rpc().getTokenAccountBalance(await tokenAccountFor(m.o.vault, m.o.burnMint, tokenProgram)).send().then(r => BigInt(r.value.amount), () => 0n)
      if (held < m.o.burn) throw new Error('the vault holds fewer tokens than this order burns: its owner has to top it up')
      part = await burnPart({ order: m.o, tokenProgram, vaultTokens: held, payer: { address: me } })
    }
    // version 3: the vault's USDC account, and for a swap a route built now (Jupiter on mainnet, the test swap program on devnet)
    const o = m.o, payer = { address: me }
    const usdcHeld = o.version === 3 ? await rpc().getTokenAccountBalance(await tokenAccountFor(o.vault, TOKENS[net].usdc, TOKEN_PROGRAM)).send().then(r => BigInt(r.value.amount), () => 0n) : 0n
    const outTp = o.outMint ? (tokens[o.outMint]?.program || TOKEN_PROGRAM) : TOKEN_PROGRAM
    const buildTx = async maxAccounts => {
      let route = null, buyer = []
      if (o.kind === KIND.swap) {
        say('Finding a swap route…')
        const where = await v3Part({ order: o, payer, route: { accounts: [], data: new Uint8Array(1) }, outTokenProgram: outTp })
        if (net === 'mainnet') {
          const { inMint, outMint } = swapMints(o)
          const b = await jupiterBuild({ inMint, outMint, amount: o.amount, taker: o.vault, destination: where.output, maxAccounts, fetchImpl: viaRelayer })
          if (b.outAmount < o.minOut) throw new Error(`the price moved: the swap gives ${outText(o, b.outAmount)} now, the order asks at least ${outText(o, o.minOut)}. Try again later.`)
          route = b.route
        } else {
          const out = devnetQuote({ input: o.input, amount: o.amount })
          if (out < o.minOut) throw new Error('the devnet test rate gives less than the order asks')
          route = (await testRoute({ order: o, input: where.input, output: where.output, out })).route
        }
        // Accounts the route needs from the vault that it cannot make itself (its own account for the token bought, Pump's volume account): you make them first.
        buyer = await buyerAccountIxs({ route, buyer: address(o.vault), payer: me, outMint: swapMints(o).outMint, outTokenProgram: outTp, exists: async a => !!(await rpc().getAccountInfo(address(a), { encoding: 'base64' }).send()).value })
      }
      const p = await v3Part({ order: o, payer, vaultUsdc: usdcHeld, route, outTokenProgram: outTp })
      const ix = executeIx({ program: address(c.program), relayer: payer, vault: address(o.vault), destination: address(o.destination), order: m.order, signature: m.signature, token: part.token, extra: p.extra, routeData: p.routeData })
      const { value: blockhash } = await rpc().getLatestBlockhash().send()
      return compileTransaction(pipe(
        createTransactionMessage({ version: 1 }),
        x => setTransactionMessageFeePayer(me, x),
        x => setTransactionMessageLifetimeUsingBlockhash(blockhash, x),
        x => setTransactionMessageConfig({ computeUnitLimit: o.kind === KIND.swap ? 1_400_000 : 600_000, loadedAccountsDataSizeLimit: (o.kind === KIND.swap ? 64 : 4) * 1024 * 1024 }, x),
        x => appendTransactionMessageInstructions([...buyer, ...part.pre, ...p.pre, ix], x),
      ))
    }
    let unsigned, last
    for (const maxAccounts of o.kind === KIND.swap ? [24, 18, 14, 10] : [0]) {
      try { unsigned = await buildTx(maxAccounts); break } catch (e) { last = e; if (!/too large|exceed|size/i.test(e.message)) throw e }
    }
    if (!unsigned) throw new Error('no swap route small enough for one transaction right now: ' + last.message)
    say('Checking the order…')
    const sim = await rpc().simulateTransaction(getBase64EncodedWireTransaction(unsigned), { encoding: 'base64', sigVerify: false }).send()
    if (sim.value.err) {
      const code = (sim.value.logs || []).join('\n').match(/custom program error: 0x([0-9a-f]+)/)
      throw new Error(code ? `the program refuses it: ${ERRORS[parseInt(code[1], 16)] || code[1]}` : `it would fail: ${json(sim.value.err)}`)
    }
    say('Sign in your wallet…')
    const [{ signedTransaction }] = await wallet.features['solana:signTransaction'].signTransaction({ transaction: new Uint8Array(getTransactionEncoder().encode(unsigned)), account, chain: c.chain })
    const signed = getTransactionDecoder().decode(signedTransaction)
    const sig = getSignatureFromTransaction(signed)
    say('Sending…')
    await rpc().sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' }).send()
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 1000))
      const { value: [st] } = await rpc().getSignatureStatuses([sig]).send()
      if (st?.err) throw new Error(`sent, but it failed: ${json(st.err)}`)
      if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') {
        say(`Done. You earned ${sol(m.o.fee)} SOL. <a href="${link('tx', sig)}" target="_blank" rel="noopener">See the transaction</a>`, 'ok')
        m.status = 'done'; busy = false; setTimeout(load, 4000); return
      }
    }
    say(`Sent, still confirming. <a href="${link('tx', sig)}" target="_blank" rel="noopener">See the transaction</a>`)
  } catch (e) { say(esc(e.message), 'bad'); btn.disabled = false }
  busy = false
}

let tt
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(tt); tt = setTimeout(() => el.classList.remove('show'), 4000) }

$('#refresh').onclick = load
renderWallet()
load()
setInterval(() => !busy && load(), 20000)
