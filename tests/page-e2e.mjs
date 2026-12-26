// The open relay page end to end, in a real browser: a local validator with the program, a vault made through
// the relayer, two signed orders on a stand-in Edgenet yard, and a test wallet (Wallet Standard, v1 signing)
// that executes the first order from the page and earns its fee.
//   npm run build && node tools/build-web.mjs && node tests/page-e2e.mjs
// Needs solana-test-validator and solana-keygen on PATH, and Playwright (PLAYWRIGHT=/path/to/playwright/index.mjs).
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import http from 'node:http'
import assert from 'node:assert/strict'
import { createSolanaRpc, address, generateKeyPairSigner, lamports, getTransactionDecoder, getTransactionEncoder, signBytes } from '@solana/kit'
import { newKey, vaultFor, encodeOrder, signOrder, NETWORK } from '../sdk/order.mjs'
import { yardMemo } from '../sdk/yard.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright')
const root = new URL('..', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'openrelay-page-'))
const shots = process.env.SHOTS || dir
const SO = join(root, 'program/target/deploy/brainblox_openrelay.so')
const program = address(execFileSync('solana-keygen', ['pubkey', join(root, 'program/target/deploy/brainblox_openrelay-keypair.json')]).toString().trim())
const relayerKey = join(dir, 'relayer.json')
execFileSync('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', relayerKey])
const relayerAddr = address(execFileSync('solana-keygen', ['pubkey', relayerKey]).toString().trim())
const RPC = 'http://127.0.0.1:8899', RELAY = 'http://127.0.0.1:8787', SOL = 1_000_000_000n
const procs = [], servers = []
const stop = () => { procs.forEach(p => p.kill('SIGINT')); servers.forEach(s => s.close()) }
process.on('exit', stop)
const wait = ms => new Promise(r => setTimeout(r, ms))
const b64 = u => Buffer.from(u).toString('base64')

procs.push(spawn('solana-test-validator', ['--reset', '--quiet', '--ledger', join(dir, 'ledger'), '--bpf-program', program, SO], { stdio: 'ignore' }))
const rpc = createSolanaRpc(RPC)
for (let i = 0; ; i++) { try { await rpc.getVersion().send(); break } catch { if (i > 60) throw new Error('validator did not start'); await wait(1000) } }
await wait(3000)
const airdrop = async (to, n) => {
  const sig = await rpc.requestAirdrop(to, lamports(n)).send()
  for (let i = 0; i < 30; i++) { await wait(500); const { value: [s] } = await rpc.getSignatureStatuses([sig]).send(); if (s?.confirmationStatus) return }
}
const bal = async a => (await rpc.getBalance(a).send()).value

// a vault, made through the relayer once its address holds the rent
await airdrop(relayerAddr, 5n * SOL)
procs.push(spawn('node', [join(root, 'relayer/relayer.mjs')], { env: { ...process.env, RPC_URL: RPC, PROGRAM_ID: program, NETWORK: 'devnet', RELAYER_KEY: relayerKey }, stdio: 'ignore' }))
for (let i = 0; ; i++) { try { await fetch(RELAY + '/health'); break } catch { if (i > 30) throw new Error('relayer did not start'); await wait(500) } }
const key = newKey(new Uint8Array(32).fill(77))
const { vault } = await vaultFor(program, key.publicKey)
await airdrop(vault, 2n * SOL)
const made = await (await fetch(RELAY + '/vault', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publicKey: b64(key.publicKey) }) })).json()
assert.ok(made.signature, made.error)

// two signed orders on a stand-in Edgenet yard
const dest = (await generateKeyPairSigner()).address
const now = BigInt(Math.floor(Date.now() / 1000))
// order #1 is the bigger one, so it is listed first even though it has to wait for #0
const amounts = [SOL / 5n, SOL / 2n]
const orders = [0n, 1n].map(number => {
  const order = encodeOrder({ version: 2, network: NETWORK.devnet, program, vault, number, expires: now + 3600n, destination: dest, amount: amounts[Number(number)], fee: 50_000n })
  return { order, signature: signOrder(order, key.secretKey) }
})
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' }
servers.push(http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end() }
  let body = ''; for await (const c of req) body += c
  const { id, method } = JSON.parse(body)
  const result = method === 'getSignaturesForAddress'
    ? orders.map((o, i) => ({ signature: 'edgenetTx' + i, blockTime: Number(now) - i, err: null, memo: yardMemo(o.order, o.signature) })).reverse()
    : null
  res.writeHead(200, cors); res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
}).listen(8790))

// the page, served as files
const types = { '.html': 'text/html', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' }
servers.push(http.createServer((req, res) => {
  const p = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/$/, '/index.html'))
  if (!p.startsWith(root) || !existsSync(p)) { res.writeHead(404); return res.end() }
  res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream' }); res.end(readFileSync(p))
}).listen(8795))

// a test wallet: Wallet Standard, signs v1 transactions with a key held by this script
const executor = await generateKeyPairSigner()
await airdrop(executor.address, SOL)
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {})
const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } })
const errors = []
page.on('pageerror', e => errors.push(e.message))
await page.exposeFunction('testWalletSign', async txB64 => {
  const tx = getTransactionDecoder().decode(Buffer.from(txB64, 'base64'))
  const sig = await signBytes(executor.keyPair.privateKey, tx.messageBytes)
  return b64(getTransactionEncoder().encode({ ...tx, signatures: { ...tx.signatures, [executor.address]: sig } }))
})
await page.addInitScript(addr => {
  const account = { address: addr, publicKey: new Uint8Array(32), chains: ['solana:devnet'], features: ['solana:signTransaction'] }
  const wallet = {
    version: '1.0.0', name: 'Test Wallet', chains: ['solana:devnet'], accounts: [account],
    icon: 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#3B2FC9"/></svg>'),
    features: {
      'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [account] }) },
      'solana:signTransaction': {
        version: '1.0.0', supportedTransactionVersions: ['legacy', 0, 1],
        signTransaction: async (...inputs) => Promise.all(inputs.map(async ({ transaction }) => {
          const out = await window.testWalletSign(btoa(String.fromCharCode(...transaction)))
          return { signedTransaction: Uint8Array.from(atob(out), c => c.charCodeAt(0)) }
        })),
      },
    },
  }
  const cb = ({ register }) => register(wallet)
  try { window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: cb })) } catch {}
  window.addEventListener('wallet-standard:app-ready', ({ detail }) => cb(detail))
}, executor.address)

await page.goto(`http://127.0.0.1:8795/?network=devnet&rpc=${encodeURIComponent(RPC)}&program=${program}&yard=${encodeURIComponent('http://127.0.0.1:8790')}`)
await page.waitForSelector('.card')
await page.screenshot({ path: join(shots, 'openrelay-page-before.png'), fullPage: true })
const cards = await page.locator('.card').allInnerTexts()
console.log('cards:', cards.map(c => c.split('\n')[0] + ' | ' + c.split('\n')[1]))
assert.match(cards[0], /Send 0\.5 SOL\nWaiting for an earlier order/, 'biggest first')
assert.match(cards[1], /Send 0\.2 SOL\nReady/)

await page.getByText('Connect Test Wallet').click()
const before = await bal(executor.address)
await page.locator('.exec').first().click()
await page.waitForSelector('.res .ok', { timeout: 60000 })
console.log('result:', await page.locator('.res .ok').innerText())
assert.equal(await bal(dest), SOL / 5n)
const earned = (await bal(executor.address)) - before
console.log('executor earned', earned, 'lamports after the Solana fee')
assert.ok(earned > 0n)
await page.screenshot({ path: join(shots, 'openrelay-page-after.png'), fullPage: true })

await wait(5000)
await page.waitForFunction(() => document.querySelectorAll('.tag.ready').length === 1)
const after = await page.locator('.card').allInnerTexts()
console.log('after reload:', after.map(c => c.split('\n')[0] + ' | ' + c.split('\n')[1]))
assert.match(after[0], /Send 0\.5 SOL\nReady/, 'order #1 is now its turn')
assert.match(after[1], /Send 0\.2 SOL\nExecuted/, 'executed orders stay, marked Executed')
assert.equal(await page.locator('h3', { hasText: 'Executed' }).count(), 1)
assert.deepEqual(errors, [])
await page.screenshot({ path: join(shots, 'openrelay-page-next.png'), fullPage: true })
console.log('\npage end-to-end checks passed; screenshots in', shots)
await browser.close()
stop()
process.exit(0)
