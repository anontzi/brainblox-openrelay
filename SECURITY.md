# Security

This program has **not been audited.** It is written to go to Solana mainnet without an audit, so treat any vault as experimental: **keep at most 1 SOL (and 100 USDC) in a vault**, and only what you can afford to lose. The per-order limit does not stop anyone from sending more SOL to a vault, and a bug could get around it, so the advice matters on its own. For now the program also lets one order take at most 1 SOL or 100 USDC.

## Vault v1 is final

The mainnet program `3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743` can no longer be upgraded: its upgrade authority was revoked on 27 December 2026 ([transaction](https://solscan.io/tx/5KesMnJJwJv5CbUb6wSENCy1ZKR4gCn3E9Qc5Z4trvU7qGyTJ65qtqCuFRkkXU9pe8CV4VoqPPnaM18dSRd4af6u)). Nobody, the team included, can change its code, and it has no admin key that could move a vault. The flip side is that a bug can not be patched in place either: a fix would ship as a new program, and owners would move by closing their v1 vault (everything, the rent included, goes back to them) and opening one on the new program.


What the tests cover is in `tests/openrelay.test.mjs`: changed amount, destination or fee, a destination account that is not the one signed, replays, expired orders, orders for another vault, program or network, signatures from another key, an unknown order kind, taking more than the vault holds or its rent, replacing a vault's key, SOL sent before the vault existed, closing a vault, the 1 SOL limit per order and per close, a close order with an amount, turning a send into a close, and old orders after a vault is closed and opened again.

`tests/burn.test.mjs` covers version 2 orders that burn a token or pay a platform fee: a relayer that leaves the token accounts out, lowers or removes the burn, passes another mint, token account or token program, redirects, drops or changes the platform fee, or closes into someone else's token account; a vault holding fewer tokens than the burn; and closes with and without tokens left, with Token and Token-2022. `tests/upgrade.test.mjs` runs version 1 orders against the first program's build and checks that neither version runs on the other program.

`tests/swap.test.mjs` covers version 3 orders (USDC and swaps) against the real program and a test swap program: swaps into the vault and out to an address, sending USDC, a close that empties USDC and wrapped SOL, and cheating routes and relayers: a route that gives less than the signed minimum, takes more than the amount, takes from another token account of the vault, leaves less in a vault token account it passes through, leaves a delegate on the vault's account, or goes through another program; an output account that is not the destination's; a changed token, minimum or amount; orders over 1 SOL or 100 USDC; other tokens into the vault; and a decoy in place of the vault's USDC account at close.

**Swaps call another program.** On mainnet the program calls Jupiter's aggregator with the vault as a signer, for the vault's input account only. The program checks the result rather than the route (at most the amount out, at least the minimum in, any other vault token account the route passes through unchanged, no delegate or close authority left behind), but it does rely on Jupiter and the exchanges it routes through behaving as their own programs say. A swap whose route needs more accounts than fit in one transaction, or nests program calls too deeply, fails and moves nothing.

An end-to-end run with the relayer on a local validator covers making a vault, sending SOL, a replay, a changed destination and closing; `tests/relayer-burn-e2e.mjs` does the same with a Token-2022 burn token, including the vault's token account made by the relayer and the rest of the tokens sent back on close; `tests/relayer-swap-e2e.mjs` runs version 3 through the relayer: a vault with its USDC account, swaps into and out of the vault, a minimum the price can not meet, a USDC send and a close.

Orders in the open relay yard are public before they run. That is by design: it is what lets anyone execute them. Nothing in an order can be changed by whoever executes it.

What is not covered yet: fuzzing, and formal checks of the order rules.

If you find a problem, open an issue without the details and ask for a private way to send them, or reach [@brainbloxsol](https://x.com/brainbloxsol) on X.

Keys: your ML-DSA-44 secret key never leaves the device that signs. The program only ever sees public keys and signatures. There is no recovery: if the key is lost, so is what the vault holds. Keep a backup of the key's seed.
