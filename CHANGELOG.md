# Changelog

## 2027-01-01

- Relayer: optional `V3_URL` passes requests under `/v3/` on to a BloxVault Gate (Vault v3) relayer, so one public address serves both. Vault v1 paths are unchanged

## 2026-12-31

- `tools/exit-v1.mjs`: take everything out of a Vault v1 from the terminal with your 24 words. Vault v1 is being retired as the web app moves to Vault v3; the program itself is final and keeps running.

## 2026-12-27

- Relayer: `GET /<network>/stats` serves burn totals for pages, so a page asks once instead of reading every transaction itself (which ran into the RPC's rate limit). Every 5 minutes (`STATS_EVERY`) it reads only the new transactions of the program, adds up the token its orders burned and, with `STATS_WALLET`, one wallet's burns and buys of it; it reads v1 transactions, waits and asks again when the RPC says "rate limit", and picks up where it stopped. `relayer/stats.mjs`.
- Open relay page: the live page ignores `?program=`, `?rpc=` and `?yard=` in its address; they only work on your own machine (localhost or a file). A shared link could otherwise point the Execute button at another program, and the wallet that executes would sign for it.
- Vault v1 is final: the upgrade authority of the mainnet program `3Uf6QVa2…` was revoked ([transaction](https://solscan.io/tx/5KesMnJJwJv5CbUb6wSENCy1ZKR4gCn3E9Qc5Z4trvU7qGyTJ65qtqCuFRkkXU9pe8CV4VoqPPnaM18dSRd4af6u)), so nobody, the team included, can change it. Before that it ran four Jupiter swaps and a close on mainnet through a relayer run on its own machine with a new wallet, and passed the full test suite. README, SECURITY and DEPLOY say so; new features will ship as new programs, and vaults on v1 keep running.

## 2026-12-26 (mainnet open)

- Open relay page: which wallets can execute orders (Backpack, Jupiter Wallet; not Phantom yet) and the relayer guide now sit in a box right under the wallet buttons, instead of in the opening paragraph.
- Open relay page and README: Jupiter Wallet signs v1 too, so it connects like Backpack; the note names both.
- Open relay page: Backpack registers itself twice (one entry signs v1, one does not); the page now keeps the entry that signs v1, so Backpack connects instead of showing greyed out. It also redraws when a wallet changes or loads late, and logs the wallets it sees in the console.
- Open relay page: every Solana wallet is listed; those that sign v1 (Backpack) connect right away, the others (Phantom, MetaMask) show greyed out as "can't sign v1 yet", with a link to Backpack and to Run your own relayer.
- Open relay page: the wallet note links to the new Run your own relayer guide for anyone who wants to execute orders and earn their fees.
- Open relay page: the wallet note no longer says Phantom and Backpack sign v1 transactions (Phantom announces legacy and v0 only); it says orders still run through the official relayer after 120 seconds.
- Relayer: a path without `/mainnet` or `/devnet` now means mainnet (it meant devnet).
- Open relay page opens on Mainnet, with the Mainnet tab first; Devnet is only for trying things with test SOL.
- Relayer: browsers may send the headers Solana's JS client adds (such as `solana-client`), so the open relay page can read mainnet through the RPC pass-through (it showed "Could not read the yard: Failed to fetch").
- Pages reach mainnet through the official relayer: the public mainnet RPC answers browsers with "Access forbidden", so the bunker's swap form failed at "Get the price". The relayer now passes on page RPC calls (only reads, simulation and a transaction the page signed itself; batches and other methods are refused) and Jupiter quotes (`POST /<network>/rpc`, `GET /mainnet/quote`). The open relay page uses both on mainnet.
- README: why a swap's route is kept small (v1 transactions are capped at 4,096 bytes and have no lookup tables; the order and signature take about 2.7 KB), SIMD-0742 and our numbers in SIMD discussion #795.

## 2026-12-26

- The SDK is on npm as `brainblox-openrelay` (0.3.0): one import for everything (`sdk/index.mjs`), or `brainblox-openrelay/order`, `/route`, `/yard` and `/idl.json`. README: how to build your own app on it, and issues and pull requests welcome.
- Open relay page: the mainnet Vault is live in the bunker; devnet stays for test SOL.

- Swaps to a token the vault never held, and swaps through Pump (PumpSwap and the pump.fun bonding curve), now run. Jupiter wants the buyer's own token account for the token bought, even when the result goes to another address, and failed with InvalidTokenAccount (6025) when the vault had none; Pump makes a per-buyer volume account on the first buy and charges the buyer, which a vault cannot pay ("`from` must not carry data"). The relayer and the open relay page make both first, paid by the executor (`buyerAccountIxs` in `sdk/route.mjs`). The vault's account is made empty and the program already requires it to stay empty. No program change.

- Program: a swap route may pass through the vault's other token accounts, as Jupiter's multi-hop routes do (they use the vault's USDC account as a stop between hops), as long as each comes out holding exactly the same, still the vault's, with no delegate or close authority; at most four. Before, any such account in the route was refused, so Jupiter's split routes failed on mainnet. The destination's own token account is no longer checked for a delegate: only the vault's are. The test swap program can now play a multi-hop route and one that takes from a stop.

- Swaps may load up to 64 MiB of accounts (Solana's limit): a Jupiter route loads its exchanges' programs, which the 4 MB limit for other orders refused on mainnet. Relayer and open relay page.

- Version 3 of the program, live on mainnet at the same address: a vault holds USDC as well as SOL, and swaps through Jupiter straight from the vault. New order kinds: send USDC (kind 3) and swap (kind 4), in 279-byte orders that add what leaves the vault, the token a swap buys and a fee in USDC (ORDER.md). A swap is signed with a minimum received; whoever executes it picks the route, and the program measures what left the vault and what arrived. Into the vault only SOL ⇄ USDC; SOL or USDC can buy any token straight to an address. A version 3 close also sends all the vault's USDC and closes its USDC account. One order takes at most 1 SOL or 100 USDC. Version 2 orders still run; existing vaults keep working.
- `test-swap/`: a stand-in swap program for tests and devnet, where Jupiter does not run. `tests/swap.test.mjs` and `tests/relayer-swap-e2e.mjs` cover version 3, cheating routes included.
- SDK: `encodeOrder` writes version 3 orders (`input`, `outMint`, `tokenFee`), `v3Part` gives the accounts each kind needs, `sdk/route.mjs` builds swap routes (Jupiter's Router on mainnet, the test swap program elsewhere).
- Relayer: `SWAPS=1` (or `MAINNET_SWAPS=1`) makes each vault's USDC account and runs version 3 orders; a swap priced below its minimum waits in the yard until it expires.
- Open relay page: shows USDC sends and swaps ("swap 0.5 SOL for at least 29.4 USDC") and executes them with a route built at that moment.

- README: how to use the Vault on mainnet and devnet, and an up-to-date status table.

- README: mainnet first (live, verified), then the audit note and devnet.

- Explorer metadata: the IDL now lists the version 2 order fields (burn token and amount, platform and fee) and the optional platform and token accounts; `program/idl.json` and `program/security.json` in the repo are the mainnet ones.

- Live on mainnet: [`3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743`](https://solscan.io/account/3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743), version 2, a verified build of commit `d23bf79` (Docker build with `solana-verify`, image 4.2.0, `--arch v3 --features mainnet`; [verification](https://verify.osec.io/status/3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743)). IDL and security.txt published with the Program Metadata program. The open relay page lists mainnet orders.
- Version 2 of the program, the one for mainnet: an order can name a token (Token or Token-2022) and an amount to burn from the vault's token account, and a platform address and fee in SOL. Both are part of the signed order (238 bytes, ORDER.md), so a relayer can not skip, lower or redirect them. A close that burns also sends the rest of the token to the destination's own token account and closes the vault's token account; its rent goes to whoever brings the close, which pays for the destination's token account when one has to be made. The vault now keeps the sha256 of its key, so the program can sign token moves for it.
- Version 2 is on devnet for testing at [`92cERu4E3H5kQCdNWaKwNHnBjU327p2EFV6E9ekyapbR`](https://explorer.solana.com/address/92cERu4E3H5kQCdNWaKwNHnBjU327p2EFV6E9ekyapbR?cluster=devnet): a vault made through the relayer with its token account, a send that burned the token, and a close that burned it and closed the vault, all run there. The devnet program everyone uses, [`eyr2uY8w…`](https://explorer.solana.com/address/eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm?cluster=devnet), is unchanged: version 1 orders, no burn.
- The SDK writes version 1 or 2 orders (`encodeOrder({ version })`) and reads both; the yard and the relayer take both. Tests run version 1 orders against the first program's build and version 2 against the new one, and check that neither runs on the other.
- Relayer: `BURN_MINT` (or `DEVNET_`/`MAINNET_BURN_MINT`) makes each new vault's token account for that token (the relayer pays its rent) and shows the vault's balance of it; orders that burn get their token accounts added. Transactions may load up to 4 MB of accounts, since a close with a token loads the token programs too.
- Open relay page: shows what an order burns and adds the token accounts when you execute it.

- One relayer for both networks: `relay.brainblox.world/devnet/...` and `/mainnet/...`, each with its own RPC, program and key (`DEVNET_*` and `MAINNET_*` settings); paths without a network still mean devnet. The yard watcher executes each order on the network signed into it.
- Yard memos name their network (`brainblox openrelay devnet | …`), so the yard is readable in an explorer; the name must match the signed network byte, and memos without it are still read.
- Devnet in the bunker: the Network menu next to the Vault on brainblox.world/bunker switches to Solana devnet (test SOL) on the same page, with the same key.
- Yard fallback: the relayer watches the open relay yard on Edgenet and executes any order nobody has executed within 120 seconds (`WAIT`, `YARD_WATCH=0` turns it off). The bunker now posts every order to the yard, so anyone can execute it first and earn the fee. Tested on devnet: a yard order executed by the relayer 130 seconds after it was posted.
- On devnet: the Brainblox bunker has a Vault button (make, activate, send, close, signed offline with the PIN), coming soon for everyone while our team tests it; the open relay page is online at brainblox.world/openrelay, and the official devnet relayer runs at relay.brainblox.world. The page links to the bunker for your own vault.
- `sdk/browser.mjs` and `web/openrelay-sdk.js`: the SDK as one browser module for apps that hold the key themselves (the bunker copies it).
- The relayer also reads its keypair from `RELAYER_KEY_JSON`, for hosts where secrets are environment variables.
- Not audited, so keep at most 1 SOL in a vault: said at the top of the README, in SECURITY.md and on the open relay page, and a yellow note on any order whose vault holds more than 1 SOL.
- Limit for now: an order takes at most 1 SOL out of a vault, amount and relayer fee together; a close takes at most 1 SOL plus the vault's rent. The program refuses more (error 17, TooBig), and the relayer and the page say why. Devnet program upgraded.
- Deployed on devnet: [`eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm`](https://explorer.solana.com/address/eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm?cluster=devnet). IDL and security.txt published with the Program Metadata program. The open relay page points at it.
- Live run on devnet and Edgenet (`tests/live-devnet.mjs`): a vault made through the relayer from SOL sent to its address, orders sent by the official relayer, an order posted in the real Edgenet yard with the player's own ML-DSA key, read back, and executed from the open relay page with a test wallet ([transaction](https://explorer.solana.com/tx/4ZJe1UTuQ3bVgd9J7insQ3A8zKjtsSdxTo4oAbjNtbD8pGFmNj4Q7Unxyisf6cfNvEMRjDbr2Vc98t24TeCSs2sN?cluster=devnet)).
- Yard posts ask for 1.4 million compute units: the memo program uses about 1.2 million to check a 3.4 KB memo, and the first try at 200,000 failed.
- `edgenetKey(seed)` in `sdk/yard.mjs` gives the same Edgenet key as the game from the same seed.
- Open relay page: orders not executed yet come first, biggest first (a close order counts as everything its vault holds). Executed orders stay listed under Executed, marked Executed; expired ones come last.
- Open relay yard: a signed order can be posted as a memo on Solana Edgenet with the player's own ML-DSA key (`sdk/yard.mjs`), no server in between. About 7.4 KB per post.
- Open relay page (`index.html`): lists the yard's orders with their status (ready, waiting for an earlier order, done, expired) and executes one with any Wallet Standard wallet that signs v1 transactions; the executor pays Solana's fee and earns the order's fee. Tested end to end in a browser with a test wallet on a local validator.
- Relayer (`relayer/relayer.mjs`): checks an order, simulates it and sends it as a v1 transaction; makes a vault once its address holds the rent. Tested end to end on a local validator: make a vault, send SOL, a replay and a changed destination refused, close the vault.
- Explorer metadata: `tools/make-metadata.mjs` writes a Codama IDL and security.txt for the Program Metadata program, and the program carries a security.txt in its binary.
- `DEPLOY.md`: devnet and mainnet deploy, metadata and the verified build with `solana-verify`.
- Close order (kind 2): sends everything, rent included, to the destination minus the relayer fee. A 16-byte record keeps the next order number, so if the same key opens the vault again, orders signed before the close stay dead.
- Docs: vault rent (about 0.053 SOL today, refunded on close), who can pay it, and the minimum for sending to a brand-new address.
- First version of the program: vaults locked to one ML-DSA-44 key, signed orders that send SOL, order numbers against replays, expiry, network and program checks, and a fee for the relayer.
- A vault is made in one transaction: three GrowVault steps (Solana grows an account by 10,240 bytes per instruction, a prepared key is 20,544 bytes), then LockVault.
- `sdk/order.mjs` builds, signs and sends orders. `ORDER.md` describes every byte.
- 18 tests run every cheating attempt against the real program in LiteSVM.
