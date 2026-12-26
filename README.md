# Brainblox open relay

Post-quantum vaults on Solana. You sign orders offline with an ML-DSA-44 key, any relayer brings them on chain, and the Brainblox program checks the signature before any SOL moves.

Work in progress, **not audited**. Keep at most 1 SOL in a vault for now. See [SECURITY.md](SECURITY.md).

**Live on devnet:** program [`eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm`](https://explorer.solana.com/address/eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm?cluster=devnet), with its IDL and security.txt published on chain. Open relay page: [anontzi.github.io/brainblox-openrelay](https://anontzi.github.io/brainblox-openrelay/).


**Use it on devnet:** execute other people's signed orders on the [open relay page](https://brainblox.world/openrelay). Making, sending and closing your own vault in the [Brainblox bunker](https://brainblox.world/bunker) (the Vault button) is coming soon: our team is testing it, and you can look around it now. The official devnet relayer runs at `https://relay.brainblox.world`. It also watches the yard: an order nobody has executed within 120 seconds is executed by the official relayer, so every order runs even when no one else is around.
## How it works

1. **Make a vault once.** The vault is an account owned by the program, at the address `["vault", sha256(your ML-DSA-44 public key)]`. Your public key is locked into it and can never change. Its rent deposit is about 0.053 SOL at today's rate; you get it back when you close the vault. Anyone can pay it, and if you send SOL to the address first, the vault is paid from that.
2. **Fund it once,** from any wallet or straight from an exchange. SOL sent to the address before the vault exists is kept.
3. **Sign orders offline.** An order says how much to send, where, the relayer's fee, its order number and when it expires ([ORDER.md](ORDER.md)). A close order takes everything out, the vault's rent included.
4. **Send it, two ways.** Hand it to a relayer for a fast landing, or post it on the **open relay yard** (a public yard on Solana Edgenet, posted with your own ML-DSA key, no server in between), where anyone can execute it from the [open relay page](index.html) with their own wallet and earn its fee. The same order can go both ways; the first one in runs and the other is refused.
5. **Whoever sends it is paid.** The relayer or executor pays Solana's Ed25519 transaction fee and gets the fee written in the order. Solana's native ML-DSA (SIMD-0759) is expected on mainnet in Feb 2027; until then this is how an ML-DSA key moves funds.

For now an order takes at most **1 SOL** (amount and fee together); a close takes at most 1 SOL plus the vault's rent. The program refuses more.

The program refuses an order that was changed, used before, expired, made for another vault, program or network, or signed by any key other than the vault's. A relayer can only choose not to send it, and anyone else can.

## What is in here

| Path | What it is |
|---|---|
| `program/` | The Solana program (Rust, [Pinocchio](https://github.com/anza-xyz/pinocchio), ML-DSA-44 from [blueshift-gg/solana-ml-dsa](https://github.com/blueshift-gg/solana-ml-dsa)) |
| `sdk/order.mjs` | Build, sign and read orders, make a vault, read a vault's state and next order number |
| `sdk/yard.mjs` | Post a signed order to the open relay yard on Edgenet, and read the yard |
| `index.html`, `web/` | The open relay page: lists the yard's orders and executes one with a Wallet Standard wallet that signs v1 transactions (Phantom, Backpack) |
| `relayer/relayer.mjs` | A relayer anyone can run: checks an order, simulates it and sends it as a v1 transaction |
| `tests/` | Every cheating attempt against the real program in [LiteSVM](https://github.com/LiteSVM/litesvm), and an end-to-end run with the relayer on a local validator |
| `tools/make-metadata.mjs` | Writes the explorer metadata: a Codama IDL and security.txt |
| `DEPLOY.md` | Devnet and mainnet deploy, explorer metadata and the verified build |
| `ORDER.md` | The order's bytes and what each one is for |

## Status

| | |
|---|---|
| Program: vaults, order numbers, expiry, send SOL, close the vault, relayer fee | done, tested locally |
| One order with its ML-DSA-44 check | about 275,000 compute units; making a vault about 1.1 million |
| Relayer | done, tested end to end on a local validator |
| Open relay yard and page | done; the page tested end to end in a browser with a test wallet on a local validator |
| Explorer metadata (IDL, security.txt) and verified build steps | ready, see DEPLOY.md |
| Devnet deploy | done: [`eyr2uY8w…`](https://explorer.solana.com/address/eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm?cluster=devnet), IDL and security.txt published |
| Live run on devnet and Edgenet | done: a vault made through the relayer, orders sent by the relayer, an order posted in the real Edgenet yard and executed from the page ([example](https://explorer.solana.com/tx/4ZJe1UTuQ3bVgd9J7insQ3A8zKjtsSdxTo4oAbjNtbD8pGFmNj4Q7Unxyisf6cfNvEMRjDbr2Vc98t24TeCSs2sN?cluster=devnet)) |
| Signing orders from the game's bunker | after that |
| Mainnet | after devnet |
| Tokens and swaps (with "minimum received") | later |

## Build and test

You need Rust, the Solana CLI (for `cargo build-sbf`) and Node 22.

```sh
npm install
npm run build
npm test        # every cheating attempt, in LiteSVM
npm run e2e     # relayer end to end on solana-test-validator
npm run build:web && npm run e2e:page   # the open relay page in a browser (needs Playwright)
```

## The open relay yard

A signed order is posted as a memo on Solana Edgenet: `brainblox openrelay | ` followed by base64 of the order and its signature, in a native ML-DSA transaction (SIMD-0759) signed with the player's own key, listing the yard account `sha256("brainblox open relay yard v1")`. A post is about 7.4 KB, under Edgenet's 8,192-byte limit, and uses about 1.2 million compute units (the memo program checks every byte), so it asks for the full 1.4 million. `sdk/yard.mjs` posts and reads it.

The yard is public: anyone sees an order before it runs. That is what lets anyone execute it; it is not private. Edgenet can be reset, and orders still waiting then have to be posted again; each order has an expiry anyway.

## Run a relayer

```sh
RPC_URL=<rpc> PROGRAM_ID=<program id> NETWORK=devnet RELAYER_KEY=relayer-keypair.json npm run relayer
```

On a host where secrets are environment variables, put the keypair's JSON array in `RELAYER_KEY_JSON` instead of `RELAYER_KEY`.

The relayer also watches the open relay yard on Edgenet: an order nobody has executed within `WAIT` seconds (default 120) is executed by the relayer itself. Set `YARD_WATCH=0` to turn this off, or `YARD_URL` for another Edgenet RPC.

It answers `GET /health`, `GET /vault/<public key>`, `POST /vault` and `POST /order` (see the top of `relayer/relayer.mjs`). It makes a vault only once its address already holds the rent, so a relayer only ever pays transaction fees, and every order pays the relayer the fee written in it.

## Licence

Apache-2.0
