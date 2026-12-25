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
| `sdk/order.mjs` | Build and sign orders, make a vault, read a vault's next order number |
| `tests/` | Every cheating attempt, run against the real program in [LiteSVM](https://github.com/LiteSVM/litesvm) |
| `ORDER.md` | The order's bytes and what each one is for |

## Status

| | |
|---|---|
| Program: vaults, order numbers, expiry, send SOL, close the vault, relayer fee | done, tested locally |
| One order with its ML-DSA-44 check | about 275,000 compute units |
| Devnet deploy and a relayer anyone can run | next |
| Signing orders from the game's bunker | after that |
| Mainnet | after devnet |
| Tokens and swaps (with "minimum received") | later |

## Build and test

You need Rust, the Solana CLI (for `cargo build-sbf`) and Node 22.

```sh
npm install
npm run build
npm test
```

## Licence

Apache-2.0
