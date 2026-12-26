# Changelog

## 2026-12-26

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
