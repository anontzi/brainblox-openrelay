// Burn and buyback numbers, worked out by the relayer so pages read one small answer instead of every transaction.
// Set per network: <NET>_BURN_MINT (the token vault orders burn) and, optionally, <NET>_STATS_WALLET (a wallet whose
// buys and burns of that token are counted too). Every STATS_EVERY seconds (default 300) it reads only the new
// transactions of the program and of the wallet, adds them to the totals and serves them at GET /<network>/stats.
// STATS_FILE (optional) keeps the totals across restarts.
import { readFileSync, writeFileSync } from 'node:fs'

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const WSOL = 'So11111111111111111111111111111111111111112'
const sleep = ms => new Promise(r => setTimeout(r, ms))

export function makeStats({ name, rpcUrl, program, mint, wallet, every = 300, file = null }) {
  let maxVersion = 1
  const empty = () => ({ program: { newest: null, burned: 0, burns: 0, txs: 0 }, wallet: { newest: null, burned: 0, bought: 0, buys: 0, sol: 0, usdc: 0, txs: 0 }, updated: null })
  let s = empty()
  try { if (file) { const saved = JSON.parse(readFileSync(file, 'utf8'))[name]; if (saved?.mint === mint && saved?.walletAddress === wallet) s = saved } } catch {}
  let busy = false, lastError = null

  async function rpc(method, params) {
    for (let i = 0; i < 8; i++) {
      const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
      const j = r.status === 429 ? { error: { message: 'rate limit' } } : await r.json().catch(() => ({ error: { message: 'HTTP ' + r.status } }))
      if (j.error && /rate limit|too many|busy|HTTP 5/i.test(j.error.message)) { await sleep(1500 * (i + 1)); continue }
      if (j.error) throw new Error(j.error.message)
      return j.result
    }
    throw new Error('the RPC stayed busy')
  }
  async function getTx(sig) {
    try { return await rpc('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: maxVersion, commitment: 'confirmed' }]) }
    catch (e) { if (maxVersion === 1 && /version|param/i.test(e.message)) { maxVersion = 0; return getTx(sig) } throw e }
  }
  /** Signatures newer than `until`, oldest first (pages of 1,000). */
  async function newSigs(addr, until) {
    const out = []
    let before
    for (;;) {
      const page = await rpc('getSignaturesForAddress', [addr, { limit: 1000, ...(until && { until }), ...(before && { before }) }])
      out.push(...page)
      if (page.length < 1000) break
      before = page[page.length - 1].signature
    }
    return out.reverse()
  }
  const amountOf = p => Number(p.info.tokenAmount?.uiAmountString ?? Number(p.info.amount) / 10 ** (p.info.tokenAmount?.decimals ?? 6))
  const isBurn = p => p && /^burn(Checked)?$/.test(p.type) && p.info?.mint === mint

  // The token burned inside the program's own instructions (one burn per order that burns).
  function programTx(tx) {
    const outer = tx.transaction.message.instructions
    for (const inner of tx.meta.innerInstructions || []) {
      if (outer[inner.index]?.programId !== program) continue
      for (const x of inner.instructions) if (isBurn(x.parsed)) { s.program.burned += amountOf(x.parsed); s.program.burns++ }
    }
  }
  // What the wallet burned, and (when it is a buy with SOL or USDC) what it got and paid. The token's launch is left out.
  function walletTx(tx) {
    const keys = tx.transaction.message.accountKeys.map(k => k.pubkey ? k : { pubkey: k })
    if (keys.some(k => k.pubkey === mint && k.signer)) return
    const m = tx.meta
    const bal = (list, t) => (list || []).filter(b => b.owner === wallet && b.mint === t).reduce((a, b) => a + Number(b.uiTokenAmount.uiAmountString || 0), 0)
    let burn = 0
    for (const x of [...tx.transaction.message.instructions, ...(m.innerInstructions || []).flatMap(y => y.instructions)]) if (isBurn(x.parsed) && x.parsed.info.authority === wallet) burn += amountOf(x.parsed)
    s.wallet.burned += burn
    const got = bal(m.postTokenBalances, mint) - bal(m.preTokenBalances, mint) + burn
    const i = keys.findIndex(k => k.pubkey === wallet)
    const sol = (i < 0 ? 0 : (m.preBalances[i] - m.postBalances[i] - (i === 0 ? m.fee : 0)) / 1e9) + bal(m.preTokenBalances, WSOL) - bal(m.postTokenBalances, WSOL)
    const usdc = bal(m.preTokenBalances, USDC) - bal(m.postTokenBalances, USDC)
    if (got > 0 && (sol >= 0.002 || usdc >= 0.01)) { s.wallet.bought += got; s.wallet.buys++; s.wallet.sol += Math.max(0, sol); s.wallet.usdc += Math.max(0, usdc) }
  }

  // Reads new transactions of one address in order; stops at the first one it can not read, so the next run starts there.
  async function catchUp(addr, part, fn) {
    for (const x of await newSigs(addr, part.newest)) {
      if (!x.err) {
        const tx = await getTx(x.signature)
        if (!tx) return   // not visible to this RPC yet: next run
        if (!tx.meta?.err) fn(tx)
      }
      part.newest = x.signature
      part.txs++
      await sleep(60)
    }
  }

  async function run() {
    if (busy) return
    busy = true
    try {
      await catchUp(program, s.program, programTx)
      if (wallet) await catchUp(wallet, s.wallet, walletTx)
      s.updated = new Date().toISOString()
      lastError = null
      if (file) {
        let all = {}
        try { all = JSON.parse(readFileSync(file, 'utf8')) } catch {}
        all[name] = { ...s, mint, walletAddress: wallet }
        writeFileSync(file, JSON.stringify(all))
      }
    } catch (e) { lastError = e.message; console.error(`${name} stats:`, e.message) }
    busy = false
  }
  run()
  setInterval(run, every * 1000)

  const r2 = x => Math.round(x * 1e6) / 1e6
  return () => ({
    ready: !!s.updated, updated: s.updated, ...(lastError && { error: lastError }), mint, program, wallet,
    burned: { total: r2(s.program.burned + s.wallet.burned), wallet: r2(s.wallet.burned), orders: r2(s.program.burned), orderBurns: s.program.burns },
    bought: { total: r2(s.wallet.bought), buys: s.wallet.buys, sol: r2(s.wallet.sol), usdc: r2(s.wallet.usdc) },
    read: { program: s.program.txs, wallet: s.wallet.txs },
  })
}
