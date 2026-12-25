# Changelog

## 2026-12-26

- First version of the program: vaults locked to one ML-DSA-44 key, signed orders that send SOL, order numbers against replays, expiry, network and program checks, and a fee for the relayer.
- A vault is made in one transaction: three GrowVault steps (Solana grows an account by 10,240 bytes per instruction, a prepared key is 20,544 bytes), then LockVault.
- `sdk/order.mjs` builds, signs and sends orders. `ORDER.md` describes every byte.
- 15 tests run every cheating attempt against the real program in LiteSVM.
