# Brainblox open relay

Post-quantum vaults on Solana. You sign orders offline with an ML-DSA-44 key, any relayer brings them on chain, and the Brainblox program checks the signature before any SOL moves.

Work in progress, not audited. See [SECURITY.md](SECURITY.md).

## How it works

1. **Make a vault once.** The vault is an account owned by the program, at the address `["vault", sha256(your ML-DSA-44 public key)]`. Your public key is locked into it and can never change. Its rent deposit is about 0.053 SOL at today's rate; you get it back when you close the vault. Anyone can pay it, and if you send SOL to the address first, the vault is paid from that.
2. **Fund it once,** from any wallet or straight from an exchange. SOL sent to the address before the vault exists is kept.
3. **Sign orders offline.** An order says how much to send, where, the relayer's fee, its order number and when it expires ([ORDER.md](ORDER.md)). A close order takes everything out, the vault's rent included.
4. **Any relayer sends it.** The relayer pays Solana's Ed25519 transaction fee and gets the fee written in the order. Solana's native ML-DSA (SIMD-0759) is expected on mainnet in Feb 2027; until then this is how an ML-DSA key moves funds.

The program refuses an order that was changed, used before, expired, made for another vault, program or network, or signed by any key other than the vault's. A relayer can only choose not to send it, and anyone else can.

## What is in here

| Path | What it is |
|---|---|
| `program/` | The Solana program (Rust, [Pinocchio](https://github.com/anza-xyz/pinocchio), ML-DSA-44 from [blueshift-gg/solana-ml-dsa](https://github.com/blueshift-gg/solana-ml-dsa)) |
| `sdk/order.mjs` | Build, sign and read orders, make a vault, read a vault's state and next order number |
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
| Explorer metadata (IDL, security.txt) and verified build steps | ready, see DEPLOY.md |
| Devnet deploy | next |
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
```

## Run a relayer

```sh
RPC_URL=<rpc> PROGRAM_ID=<program id> NETWORK=devnet RELAYER_KEY=relayer-keypair.json npm run relayer
```

It answers `GET /health`, `GET /vault/<public key>`, `POST /vault` and `POST /order` (see the top of `relayer/relayer.mjs`). It makes a vault only once its address already holds the rent, so a relayer only ever pays transaction fees, and every order pays the relayer the fee written in it.

## Licence

Apache-2.0
