# Deploy, metadata and verified build

Run these on your own computer, one at a time. Nothing here needs a secret in the repo: keypairs stay on your machine (`*-keypair.json` is ignored by git).

## 1. Tools

- Rust and the Solana CLI 4.2 or newer (`solana --version`), for `cargo build-sbf`
- Node 22
- For mainnet only: Docker and `solana-verify` (`cargo install solana-verify`)

## 2. Keys

- A **program keypair**: its address becomes the program ID. `solana-keygen new -o openrelay-program-keypair.json`
- A **deployer wallet** with SOL to pay for the deploy. Use a separate key, not your everyday wallet.
- A **relayer key** for the relayer, with a little SOL for transaction fees.

## 3. Devnet

Build for devnet (the network is built in and is part of every signed order):

```sh
npm run build
```

Deploy:

```sh
solana program deploy program/target/deploy/brainblox_openrelay.so --program-id openrelay-program-keypair.json -u devnet
```

Explorer metadata (name, logo, instructions shown in plain words, security contacts):

```sh
node tools/make-metadata.mjs <program id> devnet
npx @solana-program/program-metadata write idl <program id> program/idl.json -u devnet
npx @solana-program/program-metadata write security <program id> program/security.json -u devnet
```

Run a relayer:

```sh
RPC_URL=https://api.devnet.solana.com PROGRAM_ID=<program id> NETWORK=devnet RELAYER_KEY=relayer-keypair.json npm run relayer
```

Once the program is on mainnet, the same relayer can serve both networks: keep the devnet settings and add `MAINNET_RPC_URL`, `MAINNET_PROGRAM_ID` and `MAINNET_RELAYER_KEY_JSON` (a separate key with a little SOL). Then `/devnet/...` and `/mainnet/...` each reach their own network.

If your app's orders burn a token, also set `MAINNET_BURN_MINT` to that token's mint: the relayer then makes each new vault's token account for it when it makes the vault (it pays that account's rent, about 0.002 SOL) and shows the vault's balance of it at `/mainnet/vault/<public key>`. It also serves burn totals at `/mainnet/stats`, read every 5 minutes; set `MAINNET_STATS_WALLET` to count a buyback wallet's burns and buys too.

### The open relay page

Put the program ID in `web/config.js`, rebuild the page and turn on GitHub Pages (Settings → Pages → main, root):

```sh
npm run build:web
```

## 4. Mainnet, with a verified build

Live at [`3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743`](https://solscan.io/account/3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743). What worked on an Apple Silicon Mac (Docker Desktop with the Apple Virtualization framework and Rosetta turned on; without Rosetta the x86 build image crashes): `solana-verify build --arch v3 --base-image solanafoundation/solana-verifiable-build:4.2.0 --library-name brainblox_openrelay "$PWD/program" -- --features mainnet`, a full path to `program`, and `--arch` as a `solana-verify` option rather than a cargo argument. Newer `solana-verify` versions replace `--remote` with two steps: `verify-from-repo` without `--remote` (it uploads the verification record with the upgrade authority), then `solana-verify remote submit-job --program-id <id> --uploader <authority>`. The program-metadata CLI takes `--rpc` and `--keypair` before `write`.


A verified build lets anyone check that the program on chain was built from this repo at a given commit. Build it in Docker with `solana-verify`, and deploy that exact file:

```sh
solana-verify build --library-name brainblox_openrelay program -- --arch v3 --features mainnet
solana program deploy program/target/deploy/brainblox_openrelay.so --program-id openrelay-program-keypair.json -u mainnet-beta
node tools/make-metadata.mjs <program id> mainnet
npx @solana-program/program-metadata write idl <program id> program/idl.json -u mainnet-beta
npx @solana-program/program-metadata write security <program id> program/security.json -u mainnet-beta
solana-verify verify-from-repo -u mainnet-beta --program-id <program id> https://github.com/anontzi/brainblox-openrelay --commit-hash <commit> --library-name brainblox_openrelay --mount-path program --remote -- --arch v3 --features mainnet
```

`--remote` sends the result to the public verification service, so explorers show the program as verified. The commit must be pushed first. Check the exact `solana-verify` flags with `solana-verify --help` for your version before the mainnet run.

The program also carries a `security.txt` inside the binary (see `program/src/lib.rs`).

### Upgrading mainnet to version 3

Version 3 (USDC and swaps) is an upgrade at the same address; existing vaults and version 2 orders keep working. The build is bigger than the first deploy (about 318 KB against 297 KB), so the program account is extended first. From the repo, on the commit to deploy (pushed first):

```sh
solana-verify build --arch v3 --base-image solanafoundation/solana-verifiable-build:4.2.0 --library-name brainblox_openrelay "$PWD/program" -- --features mainnet
solana program extend 3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743 32000 -u mainnet-beta
solana program deploy program/target/deploy/brainblox_openrelay.so --program-id 3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743 -u mainnet-beta --use-rpc
solana-verify get-program-hash -u mainnet-beta 3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743
npx @solana-program/program-metadata --rpc https://api.mainnet-beta.solana.com --keypair <deployer> write idl 3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743 program/idl.json
npx @solana-program/program-metadata --rpc https://api.mainnet-beta.solana.com --keypair <deployer> write security 3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743 program/security.json
solana-verify verify-from-repo -u mainnet-beta --program-id 3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743 https://github.com/anontzi/brainblox-openrelay --commit-hash <commit> --library-name brainblox_openrelay --mount-path program -- --features mainnet
solana-verify remote submit-job --program-id 3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743 --uploader <authority> -u mainnet-beta
```

The deploy writes the new build to a buffer first, which holds about 2.2 SOL of rent until the upgrade lands and then returns it; extending costs the rent of the extra bytes (about 0.22 SOL for 32,000 bytes), kept by the program. Then set `MAINNET_SWAPS=1` on the relayer, so it makes each vault's USDC account and runs version 3 orders.

## 5. Upgrade authority

The deployer stays the upgrade authority until you change it. Moving it to a multisig, or making the program immutable once it is settled, means no single key can change the program later.

The mainnet program `3Uf6QVa2…` (Vault v1) is final: after it ran send, swap and close orders on mainnet and passed the full test suite, its upgrade authority was removed with `solana program set-upgrade-authority <program id> --final` ([transaction](https://solscan.io/tx/5KesMnJJwJv5CbUb6wSENCy1ZKR4gCn3E9Qc5Z4trvU7qGyTJ65qtqCuFRkkXU9pe8CV4VoqPPnaM18dSRd4af6u)). A next version is a new deploy with a new program keypair, so a new program ID and new vault addresses; vaults on v1 keep working, and an owner moves by closing the v1 vault and opening one on the new program.
