# Security

This program has **not been audited.** It is written to go to Solana mainnet without an audit, so treat any vault as experimental: **keep at most 1 SOL in a vault**, and only what you can afford to lose. The per-order limit does not stop anyone from sending more SOL to a vault, and a bug could get around it, so the advice matters on its own. For now the program also lets one order take at most 1 SOL.

What the tests cover is in `tests/openrelay.test.mjs`: changed amount, destination or fee, a destination account that is not the one signed, replays, expired orders, orders for another vault, program or network, signatures from another key, an unknown order kind, taking more than the vault holds or its rent, replacing a vault's key, SOL sent before the vault existed, closing a vault, the 1 SOL limit per order and per close, a close order with an amount, turning a send into a close, and old orders after a vault is closed and opened again.

An end-to-end run with the relayer on a local validator covers making a vault, sending SOL, a replay, a changed destination and closing.

Orders on the open relay board are public before they run. That is by design: it is what lets anyone execute them. Nothing in an order can be changed by whoever executes it.

What is not covered yet: devnet runs, fuzzing, and formal checks of the order rules.

If you find a problem, open an issue without the details and ask for a private way to send them, or reach [@brainbloxsol](https://x.com/brainbloxsol) on X.

Keys: your ML-DSA-44 secret key never leaves the device that signs. The program only ever sees public keys and signatures. There is no recovery: if the key is lost, so is what the vault holds. Keep a backup of the key's seed.
