# Brainblox open relay

Post-quantum vaults on Solana. You sign orders offline with an ML-DSA-44 key, any relayer brings them on chain, and the Brainblox program checks the signature before anything moves. A vault holds SOL and USDC, and swaps through Jupiter straight from the vault.

**Live on Solana mainnet:** program [`3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743`](https://solscan.io/account/3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743) (version 3: SOL, USDC and swaps), a verified build of this repo ([verification](https://verify.osec.io/status/3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743)), with its IDL and security.txt published on chain. **Vault v1 is final:** its upgrade authority was revoked on 27 December 2026 ([transaction](https://solscan.io/tx/5KesMnJJwJv5CbUb6wSENCy1ZKR4gCn3E9Qc5Z4trvU7qGyTJ65qtqCuFRkkXU9pe8CV4VoqPPnaM18dSRd4af6u)), so nobody, the team included, can change this program. New features ship as new programs; vaults on v1 keep running as they are.

**Not audited yet.** One order moves at most 1 SOL or 100 USDC, and a vault should hold only what you can afford to lose. See [SECURITY.md](SECURITY.md).

**Live on devnet:** program [`eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm`](https://explorer.solana.com/address/eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm?cluster=devnet), with its IDL and security.txt published on chain. Open relay page: [brainblox.world/openrelay](https://brainblox.world/openrelay).

**Two programs on devnet:**

| Program | Orders | What it is for |
|---|---|---|
| [`eyr2uY8w…`](https://explorer.solana.com/address/eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm?cluster=devnet) | version 1 (158 bytes) | The devnet program for everyone. The Brainblox app, the open relay page and the official relayer's `/devnet` path use it. It sends and closes SOL; nothing is burned. |
| [`92cERu4E…`](https://explorer.solana.com/address/92cERu4E3H5kQCdNWaKwNHnBjU327p2EFV6E9ekyapbR?cluster=devnet) | version 2 (238 bytes) | The earlier mainnet program (token burn and platform fee), on devnet for testing. Version 3 (USDC and swaps) is tested in LiteSVM and on a local validator with the test swap program, since Jupiter does not run on devnet. |

The SDK writes any version (`encodeOrder({ version })`) and reads all three; the yard and the relayer take all three. The mainnet program reads versions 2 and 3.


**Use it:** in the [Brainblox bunker](https://brainblox.world/bunker), pick **Mainnet** or **Devnet** in the Network menu next to the Vault, then make your vault, send, swap and close. On mainnet the vault holds SOL and USDC and swaps through Jupiter; every order made in the bunker pays its executor 0.001 SOL plus 0.1% of what it sends (in USDC when it sends USDC) and burns 69 of the app's token from the vault. On devnet an order pays 0.00001 SOL, sends and closes SOL only, and burns nothing. Execute other people's signed orders on the [open relay page](https://brainblox.world/openrelay) and earn their fee. The official relayer runs at `https://relay.brainblox.world`, with `/devnet` and `/mainnet` paths for each network. It also watches the yard: an order nobody has executed within 120 seconds is executed by the official relayer, so every order runs even when no one else is around.

## How it works

1. **Make a vault once.** The vault is an account owned by the program, at the address `["vault", sha256(your ML-DSA-44 public key)]`. Your public key is locked into it and can never change. Its rent deposit is about 0.053 SOL at today's rate; you get it back when you close the vault. Anyone can pay it, and if you send SOL to the address first, the vault is paid from that.
2. **Fund it,** from any wallet: SOL, USDC and the app's token all go to the vault address, and a wallet puts tokens in the vault's own token accounts by itself. SOL sent to the address before the vault exists is kept. Some exchanges do not send to program addresses; use a wallet.
3. **Sign orders offline.** An order says how much to send, where, the relayer's fee, its order number and when it expires ([ORDER.md](ORDER.md)). A close order takes everything out, the vault's rent included. An order can also burn a token from the vault's token account and pay a platform fee in SOL; both are signed, so a relayer can not skip or change them. A version 3 order can also send USDC, or swap SOL or USDC for at least a signed minimum (see **Swaps** below).
4. **Send it, two ways.** Hand it to a relayer for a fast landing, or post it on the **open relay yard** (a public yard on Solana Edgenet, posted with your own ML-DSA key, no server in between), where anyone can execute it from the [open relay page](index.html) with their own wallet and earn its fee. The same order can go both ways; the first one in runs and the other is refused.
5. **Whoever sends it is paid.** The relayer or executor pays Solana's Ed25519 transaction fee and gets the fee written in the order. Solana's native ML-DSA (SIMD-0759) is expected on mainnet in Feb 2027; until then this is how an ML-DSA key moves funds.

For now an order takes at most **1 SOL** (amount and fees together) or **100 USDC**; a close takes at most 1 SOL plus the vault's rent, and also sends all the vault's USDC. The program refuses more. A fuller vault is emptied with send orders first, signed together with the close, so nothing is ever left behind. The fee is whatever the app writes in the order; the program pays it to whoever sends the order.

The program refuses an order that was changed, used before, expired, made for another vault, program or network, or signed by any key other than the vault's. A relayer can only choose not to send it, and anyone else can.

## Swaps

A swap order (version 3, kind 4) says what leaves the vault (SOL or USDC, and how much), the token it buys, where it goes and the **minimum received**. It does not say how to swap. Whoever executes it builds the route at that moment, through the one swap program built into the program (Jupiter's aggregator on mainnet), and the program checks the result itself:

- the vault signs only for its own input account (its wrapped SOL account or its USDC account), and nothing more than the amount may leave it;
- at least the signed minimum must arrive in the output account: the destination's own token account, or the vault's USDC or wrapped SOL account for a swap into the vault;
- any other token account of the vault the route passes through (Jupiter uses them as stops between hops) must come out holding exactly the same, and the vault's accounts may not be left with a delegate or a close authority;
- a route through any other program is refused.

Into the vault only SOL ⇄ USDC; SOL or USDC can buy any token, sent straight to an address. A vault never holds other tokens, so nothing can be left behind when it closes. If the price moves below the minimum, the order does not run and nothing leaves the vault; it can run later while it has not expired. The bunker prices a swap with Jupiter first (dynamic slippage, at most 3%), then signs it offline, and gives it 10 minutes.

A swap runs inside one v1 transaction (4,096 bytes, and v1 has no address lookup tables), so the executor asks Jupiter for a route with few accounts and asks again with fewer when the transaction is still too large. The order and its ML-DSA-44 signature alone take about 2.7 KB. SIMD-0742 would raise the v1 limit to 8,192 bytes; we shared our mainnet numbers in [SIMD discussion #795](https://github.com/solana-foundation/solana-improvement-documents/discussions/795).

A route can need accounts from the buyer that a vault cannot make itself: Jupiter wants the buyer's own token account for the token bought (even when the result goes to another address), and Pump's PumpSwap and bonding curve charge the buyer for a per-buyer volume account on its first buy. The executor makes those first and pays their small rent, once per vault and token. The vault's own account is made empty and the program requires it to come out of the swap still empty; the volume account only records volume.

## What is in here

| Path | What it is |
|---|---|
| `program/` | The Solana program (Rust, [Pinocchio](https://github.com/anza-xyz/pinocchio), ML-DSA-44 from [blueshift-gg/solana-ml-dsa](https://github.com/blueshift-gg/solana-ml-dsa)) |
| `sdk/order.mjs` | Build, sign and read orders, make a vault, read a vault's state and next order number |
| `sdk/yard.mjs` | Post a signed order to the open relay yard on Edgenet, and read the yard |
| `sdk/route.mjs` | Swap routes for swap orders: Jupiter's Router on mainnet, the test swap program on devnet and in tests |
| `test-swap/` | A stand-in swap program for tests and devnet (Jupiter does not run there); it can also play a cheating route |
| `index.html`, `web/` | The open relay page: lists the yard's orders and executes one with a Wallet Standard wallet that signs v1 transactions (Backpack and Jupiter Wallet do; wallets that cannot, such as Phantom, show greyed out; the official relayer runs every order nobody takes within 120 seconds) |
| `relayer/relayer.mjs` | A relayer anyone can run: checks an order, simulates it and sends it as a v1 transaction |
| `tests/` | Every cheating attempt against the real program in [LiteSVM](https://github.com/LiteSVM/litesvm), cheating swap routes included, and end-to-end runs with the relayer on a local validator |
| `tools/make-metadata.mjs` | Writes the explorer metadata: a Codama IDL and security.txt |
| `DEPLOY.md` | Devnet and mainnet deploy, explorer metadata and the verified build |
| `ORDER.md` | The order's bytes and what each one is for |

## Status

| | |
|---|---|
| Program: vaults, order numbers, expiry, send SOL, close the vault, relayer fee | done, tested locally |
| Version 2: token burn (Token and Token-2022) and platform fee per order | done, tested locally and on devnet ([`92cERu4E…`](https://explorer.solana.com/address/92cERu4E3H5kQCdNWaKwNHnBjU327p2EFV6E9ekyapbR?cluster=devnet)) |
| One order with its ML-DSA-44 check | about 320,000 compute units with the burn; a swap adds the route's own (Jupiter: often 100,000 to 400,000); making a vault about 1.1 million |
| Relayer | done, tested end to end on a local validator |
| Open relay yard and page | done; the page tested end to end in a browser with a test wallet on a local validator |
| Explorer metadata (IDL, security.txt) | published on mainnet and devnet |
| Devnet deploy | done: [`eyr2uY8w…`](https://explorer.solana.com/address/eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm?cluster=devnet), IDL and security.txt published |
| Live run on devnet and Edgenet | done: a vault made through the relayer, orders sent by the relayer, an order posted in the real Edgenet yard and executed from the page ([example](https://explorer.solana.com/tx/4ZJe1UTuQ3bVgd9J7insQ3A8zKjtsSdxTo4oAbjNtbD8pGFmNj4Q7Unxyisf6cfNvEMRjDbr2Vc98t24TeCSs2sN?cluster=devnet)) |
| Vault in the Brainblox bunker (brainblox.world/bunker) | live on mainnet and devnet |
| Vault terminal inside the game | later |
| Version 3: USDC in the vault, send USDC, swaps through Jupiter with "minimum received", a close that empties USDC | done; tested in LiteSVM, with the relayer on a local validator, and in the bunker in a browser |
| Mainnet (version 3), Vault v1 | live and final: [`3Uf6QVa2…`](https://solscan.io/account/3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743), verified build from this repo, IDL and security.txt published, upgrade authority revoked ([transaction](https://solscan.io/tx/5KesMnJJwJv5CbUb6wSENCy1ZKR4gCn3E9Qc5Z4trvU7qGyTJ65qtqCuFRkkXU9pe8CV4VoqPPnaM18dSRd4af6u)) |
| Other tokens kept in a vault | later |

## Build your own app

The SDK is on npm, so you can build your own wallet, bot or app on BloxVault without cloning this repo:

```sh
npm install brainblox-openrelay
```

```js
import { edgenetKey, vaultFor, encodeOrder, signOrder, postToYard, NETWORK, KIND } from 'brainblox-openrelay'

const key = edgenetKey(seed)                       // 32-byte seed: the same key as the game and the bunker
const { vault } = await vaultFor(PROGRAM, key.keys.publicKey)
const order = encodeOrder({ network: NETWORK.mainnet, program: PROGRAM, vault, number, expires,
  kind: KIND.sendSol, destination, amount, fee })
const signature = signOrder(order, key.keys.secretKey) // offline
await postToYard(key, order, signature)            // anyone can execute it now
```

Parts can be imported on their own: `brainblox-openrelay/order`, `/route` (swap routes through Jupiter), `/yard` (the open relay yard on Edgenet), and `brainblox-openrelay/idl.json`. Every byte of an order is in [ORDER.md](ORDER.md). Node 20 or newer, or any bundler.

Issues and pull requests are welcome: a bug, a missing helper, a relayer that runs somewhere else, an app built on top. Open an [issue](https://github.com/anontzi/brainblox-openrelay/issues) or send a PR.

## Build and test

You need Rust, the Solana CLI (for `cargo build-sbf`) and Node 22.

```sh
npm install
npm run build && npm run build:test-swap
npm test        # every cheating attempt, in LiteSVM
npm run e2e     # relayer end to end on solana-test-validator
node tests/relayer-swap-e2e.mjs   # version 3: USDC and swaps through the relayer
npm run build:web && npm run e2e:page   # the open relay page in a browser (needs Playwright)
```

## Leaving Vault v1

Vault v1 is being retired: the web app is moving to Vault v3, and after that v1 has no web page. The program is final, so your vault keeps working, and you can take everything out from the terminal:

```sh
git clone https://github.com/anontzi/brainblox-openrelay.git
cd brainblox-openrelay
npm install
node tools/exit-v1.mjs
```

It asks for your 24 words (hidden, they never leave your computer) and the Solana address that gets the funds, shows what will happen, and sends nothing until you type `YES`. SOL (the rent deposit included), USDC and $BBLX go to that address. Each order pays the relayer 0.001 SOL plus 0.1% of the SOL it moves and burns 69 $BBLX; a vault over about 1 SOL takes several orders. With fewer than 69 $BBLX in the vault none is burned and it stays behind (the script warns you first). Other tokens sent to the vault address are not moved. To use your own relayer, add `--relayer http://localhost:8787/mainnet`.

## The open relay yard

A signed order is posted as a memo on Solana Edgenet: `brainblox openrelay | ` followed by base64 of the order and its signature, in a native ML-DSA transaction (SIMD-0759) signed with the player's own key, listing the yard account `sha256("brainblox open relay yard v1")`. A post is about 7.4 KB, under Edgenet's 8,192-byte limit, and uses about 1.2 million compute units (the memo program checks every byte), so it asks for the full 1.4 million. `sdk/yard.mjs` posts and reads it.

The yard is public: anyone sees an order before it runs. That is what lets anyone execute it; it is not private. Edgenet can be reset, and orders still waiting then have to be posted again; each order has an expiry anyway.

## Run a relayer

```sh
RPC_URL=<rpc> PROGRAM_ID=<program id> NETWORK=devnet RELAYER_KEY=relayer-keypair.json npm run relayer
```

On a host where secrets are environment variables, put the keypair's JSON array in `RELAYER_KEY_JSON` instead of `RELAYER_KEY`.

One relayer can serve devnet and mainnet at once, each with its own RPC, program and key: set `DEVNET_RPC_URL`, `DEVNET_PROGRAM_ID`, `DEVNET_RELAYER_KEY_JSON` and `MAINNET_RPC_URL`, `MAINNET_PROGRAM_ID`, `MAINNET_RELAYER_KEY_JSON` (or `..._RELAYER_KEY` for a file). The plain names above still set up the one network named in `NETWORK`.

`BURN_MINT` (or `MAINNET_BURN_MINT`) makes each new vault's token account for the app's burn token. `SWAPS=1` (or `MAINNET_SWAPS=1`), for a program that reads version 3 orders, also makes each vault's USDC account and runs USDC and swap orders; on mainnet swap routes come from Jupiter's public Router API (`JUPITER_API_KEY` optional). A swap whose price is below its minimum is refused and tried again by the yard watcher until it expires.

When a network burns a token, the relayer also keeps burn totals for pages at `GET /<network>/stats`: every `STATS_EVERY` seconds (default 300) it reads only the new transactions of the program and adds up the token burned by its orders. Set `MAINNET_STATS_WALLET` (or `STATS_WALLET`) to also count one wallet's burns and its buys of that token with SOL or USDC, such as an app's buyback wallet. `STATS_FILE` keeps the totals across restarts; `STATS=0` turns it off.

The relayer also watches the open relay yard on Edgenet: an order nobody has executed within `WAIT` seconds (default 120) is executed by the relayer itself. Set `YARD_WATCH=0` to turn this off, or `YARD_URL` for another Edgenet RPC.

It answers `GET /<network>/health`, `GET /<network>/vault/<public key>`, `POST /<network>/vault` and `POST /<network>/order`, plus two helpers for pages: `POST /<network>/rpc` (a JSON-RPC pass-through for reads and your own signed transaction only, since the public mainnet RPC refuses browsers) and `GET /mainnet/quote` (Jupiter's build answer) and `GET /<network>/stats` (burn totals, above), where `<network>` is `mainnet` or `devnet`; without it a path means mainnet, or the only network set up, and `GET /health` lists every network (see the top of `relayer/relayer.mjs`). The yard watcher reads each order's signed network byte and executes it on that network. It makes a vault only once its address already holds the rent, so a relayer only ever pays transaction fees, and every order pays the relayer the fee written in it.

One public address can also serve a [BloxVault Gate](https://github.com/anontzi/bloxvault-gate) (Vault v3) relayer: run it separately and set `V3_URL` to its address. Requests under `/v3/` (`/v3/health`, `/v3/rpc`, `/v3/quote`, `/v3/tx`) are passed on to it unchanged; this relayer signs nothing for them and holds no v3 key.

## Licence

Apache-2.0
