# Order format

An order is 158 bytes. The vault's owner signs exactly these bytes with ML-DSA-44 (FIPS 204, empty context), offline. The program reads the same bytes, checks every field below, and verifies the signature with the key locked in the vault before any lamport moves.

All numbers are little-endian.

| Bytes | Field | What the program checks |
|---|---|---|
| 0–18 | `"brainblox-openrelay"` | must match |
| 19 | version, `1` | must match |
| 20 | network: `1` devnet, `2` mainnet | must match the network the program was built for |
| 21–52 | program address | must be this program |
| 53–84 | vault address | must be the vault account in the instruction |
| 85–92 | order number, u64 | must be the vault's next order number; it goes up by one when the order runs |
| 93–100 | expires, i64 unix seconds | the order is refused after this time |
| 101 | kind: `1` send SOL, `2` close the vault | unknown kinds are refused |
| 102–133 | destination address | must be the destination account in the instruction |
| 134–141 | amount, u64 lamports | sent to the destination; must be `0` for a close |
| 142–149 | relayer fee, u64 lamports | paid to the relayer that brings the order |
| 150–157 | minimum received, u64 | for swap orders later; signed, but not used by kind `1` |

## The 1 SOL limit

For now one order takes at most 1 SOL out of a vault, amount and relayer fee together. A close order takes at most 1 SOL plus the vault's own rent deposit; a vault holding more is emptied with send orders first. The program refuses anything bigger (error 17). The limit will be raised once the program has been used and reviewed for longer.

## Closing a vault

A close order (kind `2`) sends everything the vault holds, its rent included, to the destination, minus the relayer fee. A 16-byte record stays at the vault address: byte 0 is `2` (closed) and bytes 8–15 hold the next order number. It keeps a tiny rent of its own (about 0.0004 SOL at today's rate).

That record is why closing is safe: if the same key opens the vault again later, the order numbers carry on from where they stopped, so no order signed before the close can ever run.

## Why each field is there

- **Program, network and vault** stop an order from being used anywhere else: on another vault, on another program, or on devnet versus mainnet.
- **Order number** stops replays. The vault keeps its next number, so each order runs once, and orders run in the order they were signed. A refused order does not use up its number.
- **Expires** stops a relayer from holding an order and sending it much later.
- **Destination, amount and fee** are signed, so a relayer cannot change where the SOL goes or raise its own fee. Changing any byte breaks the signature.

## What a relayer can and cannot do

A relayer can choose not to send an order. Anyone else can send the same signed order instead, and the fee goes to whoever sends it.

A relayer cannot change any field, use the order twice, use it on another vault, or sign its own orders for your vault: the program only accepts the key locked in the vault when it was made.

## Sending to a new address

Solana refuses to leave a brand-new account holding less than its rent minimum (about 0.00033 SOL today). An order that sends less than that to an address that holds nothing yet fails, and its number is not used up.

## Instruction data

- `GrowVault` (three times): `2 | bump | sha256(public key)`
- `LockVault`: `0 | bump | public key (1,312 bytes)`
- `Execute`: `1 | order (158 bytes) | signature (2,420 bytes)`

An `Execute` instruction is 2,579 bytes, so it is sent as a v1 transaction (up to 4,096 bytes, live on mainnet since September 2026). `sdk/order.mjs` builds all of these.
