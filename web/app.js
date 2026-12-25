// The open relay page: lists signed orders from the Edgenet board and lets anyone execute one with their
// own wallet. The wallet pays Solana's fee; the Brainblox program checks the ML-DSA-44 signature and pays
// the executor the fee written in the order. Built into app.bundle.js by tools/build-web.mjs.
import {
  createSolanaRpc, address, pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, compileTransaction, getTransactionEncoder, getBase64EncodedWireTransaction,
  getTransactionDecoder, getSignatureFromTransaction,
} from '@solana/kit'
import { getWallets } from '@wallet-standard/app'
import { decodeOrder, executeIx, vaultState, NETWORK, KIND } from '../sdk/order.mjs'
import { readBoard, EDGENET } from '../sdk/board.mjs'
import { NETWORKS } from './config.js'

const $ = s => document.querySelector(s)
const q = new URLSearchParams(location.search)
const SOL = 1e9
const ERRORS = { 3: 'wrong vault address', 4: 'vault already exists', 5: 'not a vault', 6: 'not a Brainblox order', 7: 'wrong network', 8: 'wrong program', 9: 'wrong vault', 10: 'unknown order kind', 11: 'wrong destination', 12: 'already done, or not its turn yet', 13: 'expired', 14: 'bad signature', 15: 'not enough SOL in the vault', 16: 'bad order', 17: 'too big: at most 1 SOL per order for now (a close: 1 SOL plus the vault rent, so send some out first)' }

let net = q.get('network') in NETWORKS ? q.get('network') : 'devnet'
const boardUrl = q.get('board') || EDGENET
let wallet = null, account = null, orders = [], busy = false
const cfg = () => ({ ...NETWORKS[net], ...(q.get('rpc') && { rpc: q.get('rpc') }), ...(q.get('program') && { program: q.get('program') }) })
const rpc = () => createSolanaRpc(cfg().rpc)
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

// ---- wallets: only those that can sign v1 transactions (an order is 2,579 bytes, too big for older formats)
function v1Wallets() {
  return getWallets().get().filter(w => {
    const f = w.features['solana:signTransaction']
    return f && w.features['standard:connect'] && (f.supportedTransactionVersions || []).map(String).includes('1')
  })
}
function renderWallet() {
  const box = $('#wallet')
  if (account) { box.innerHTML = `<span class="pill ok">${esc(wallet.name)} · ${short(account.address)}</span><button id="dis" class="ghost">Disconnect</button>`; $('#dis').onclick = () => { wallet = account = null; renderWallet(); render() }; return }
  const list = v1Wallets()
  if (!list.length) { box.innerHTML = '<span class="pill">No wallet here signs v1 transactions yet. Phantom and Backpack do.</span>'; return }
  box.innerHTML = list.map((w, i) => `<button class="go" data-w="${i}"><img src="${esc(w.icon)}" alt="">Connect ${esc(w.name)}</button>`).join('')
  box.querySelectorAll('[data-w]').forEach(b => b.onclick = async () => {
    const w = list[Number(b.dataset.w)]
    try { const { accounts } = await w.features['standard:connect'].connect(); wallet = w; account = accounts[0]; renderWallet(); render() } catch (e) { toast('Not connected: ' + e.message) }
  })
}
getWallets().on('register', () => !account && renderWallet())

// ---- orders
async function load() {
  const c = cfg()
  $('#net').innerHTML = Object.entries(NETWORKS).map(([k, v]) => `<button class="tab ${k === net ? 'on' : ''}" data-n="${k}">${v.label}</button>`).join('')
  $('#net').querySelectorAll('[data-n]').forEach(b => b.onclick = () => { net = b.dataset.n; history.replaceState(null, '', '?' + new URLSearchParams({ ...Object.fromEntries(q), network: net })); load() })
  if (!c.program) { orders = []; $('#prog').innerHTML = `The Brainblox open relay program is not on ${c.label} yet.`; render(); return }
  $('#prog').innerHTML = `Program <a href="${link('address', c.program)}" target="_blank" rel="noopener">${short(c.program)}</a> on ${c.label}`
  $('#list').innerHTML = '<p class="muted">Reading the board on Edgenet…</p>'
  try {
    const posts = await readBoard({ url: boardUrl })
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
  } catch (e) { $('#list').innerHTML = `<p class="bad">Could not read the board: ${esc(e.message)}</p>` }
}

const LABEL = { ready: 'Ready', waiting: 'Waiting for an earlier order', done: 'Executed', expired: 'Expired', 'no vault': 'Vault not found' }
const PENDING = new Set(['ready', 'waiting'])
const bySize = (a, b) => (b.size > a.size ? 1 : b.size < a.size ? -1 : 0)

function render() {
  // not executed yet first, biggest first; then executed; then expired or without a vault
  const pending = orders.filter(o => PENDING.has(o.status)).sort(bySize)
  const executed = orders.filter(o => o.status === 'done').sort(bySize).slice(0, 50)
  const other = orders.filter(o => !PENDING.has(o.status) && o.status !== 'done').sort(bySize).slice(0, 20)
  $('#count').textContent = `${orders.filter(o => o.status === 'ready').length} ready to execute`
  if (!orders.length) { $('#list').innerHTML = cfg().program ? '<p class="muted">No orders on the board right now.</p>' : ''; return }
  const row = m => {
    const o = m.o, what = o.kind === KIND.closeVault ? `Close vault, send everything (${sol(m.size)} SOL)` : `Send ${sol(o.amount)} SOL`
    const btn = m.status === 'ready' ? `<button class="go exec" data-id="${o.vault}:${o.number}" ${account && !busy ? '' : 'disabled'}>${account ? `Execute, earn ${sol(o.fee)} SOL` : 'Connect a wallet to execute'}</button>` : ''
    return `<div class="card ${m.status}"><div class="top"><b>${what}</b><span class="tag ${m.status}">${LABEL[m.status]}</span></div>
      <div class="facts"><span>to <a href="${link('address', o.destination)}" target="_blank" rel="noopener">${short(o.destination)}</a></span><span>vault <a href="${link('address', o.vault)}" target="_blank" rel="noopener">${short(o.vault)}</a></span><span>order #${o.number}</span><span>fee ${sol(o.fee)} SOL</span><span>${m.status === 'done' ? 'executed' : until(o.expires)}</span></div>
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
    const ix = executeIx({ program: address(c.program), relayer: { address: me }, vault: address(m.o.vault), destination: address(m.o.destination), order: m.order, signature: m.signature })
    const { value: blockhash } = await rpc().getLatestBlockhash().send()
    const msg = pipe(
      createTransactionMessage({ version: 1 }),
      x => setTransactionMessageFeePayer(me, x),
      x => setTransactionMessageLifetimeUsingBlockhash(blockhash, x),
      x => setTransactionMessageConfig({ computeUnitLimit: 600_000, loadedAccountsDataSizeLimit: 1024 * 1024 }, x),
      x => appendTransactionMessageInstructions([ix], x),
    )
    const unsigned = compileTransaction(msg)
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
