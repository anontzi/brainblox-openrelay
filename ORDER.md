# Order format

An order is 238 bytes (version 2) or 279 bytes (version 3: USDC and swaps). The vault's owner signs exactly these bytes with ML-DSA-44 (FIPS 204, empty context), offline. The program reads the same bytes, checks every field below, and verifies the signature with the key locked in the vault before any lamport moves.

All numbers are little-endian.

| Bytes | Field | What the program checks |
|---|---|---|
| 0–18 | `"brainblox-openrelay"` | must match |
| 19 | version: `2` or `3` | says how long the order is |
| 20 | network: `1` devnet, `2` mainnet | must match the network the program was built for |
| 21–52 | program address | must be this program |
| 53–84 | vault address | must be the vault account in the instruction |
| 85–92 | order number, u64 | must be the vault's next order number; it goes up by one when the order runs |
| 93–100 | expires, i64 unix seconds | the order is refused after this time |
| 101 | kind: `1` send SOL, `2` close the vault; version 3 also `3` send USDC, `4` swap | unknown kinds are refused |
| 102–133 | destination address | must be the destination account in the instruction |
| 134–141 | amount, u64 | lamports for SOL, raw units (6 decimals) for USDC; what leaves the vault; must be `0` for a close |
| 142–149 | relayer fee, u64 lamports | paid to the relayer that brings the order |
| 150–157 | minimum received, u64 | swaps: the least the destination must receive, in the bought token's raw units; must be `0` for other version 3 kinds |
| 158–189 | burn token (mint address), or all zeros | the token this order burns from the vault's token account |
| 190–197 | burn amount, u64 raw token units | burned from the vault's token account; `0` for none (then the mint must be all zeros) |
| 198–229 | platform address, or all zeros | the app that made the order, paid the platform fee |
| 230–237 | platform fee, u64 lamports | paid to the platform address; `0` for none (then the address must be all zeros) |
| 238 | version 3: what leaves the vault, `0` SOL, `1` USDC | `1` for kind 3; `0` or `1` for a swap; `0` otherwise |
| 239–270 | version 3: the token a swap buys (mint), or all zeros for SOL | must be all zeros for kinds 1–3 |
| 271–278 | version 3: relayer fee in USDC, u64 raw units | paid in USDC to the relayer's own USDC account; only when USDC leaves the vault |

## Version 3: USDC and swaps

A vault's second token is USDC (built into the program: `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` on mainnet, a test mint in the devnet build). It sits in the vault's associated token account for USDC, which the relayer makes with the vault. Swaps go through one swap program, also built in: Jupiter's aggregator `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4` on mainnet, the test swap program in `test-swap/` in the devnet build.

What a version 3 order may say:

| Kind | Leaves the vault | Arrives |
|---|---|---|
| `1` send SOL | SOL | the destination |
| `2` close | everything: SOL, rent, all USDC, and the burn token's rest | the destination (USDC to its own USDC account) |
| `3` send USDC | USDC | the destination's own USDC account |
| `4` swap, input SOL | SOL (wrapped first) | USDC into the vault (destination = the vault), or any token to the destination's own token account |
| `4` swap, input USDC | USDC | SOL into the vault or to the destination, or any other token to the destination's own token account |

A swap never puts any token but USDC into the vault, so a vault never holds tokens a close could leave behind.

Accounts after the burn accounts (version 3 always passes the destination's token account for the burn token on a close):

- send USDC: `[token program, vault's USDC account, USDC mint, destination's USDC account, relayer's USDC account (only with a USDC fee)]`
- close: `[token program, vault's USDC account, USDC mint, destination's USDC account, vault's wrapped SOL account]` (the vault accounts may not exist yet; the destination's USDC account must exist when USDC is left)
- swap: `[token program, input account, output account, swap program, rent sysvar, (USDC mint, relayer's USDC account, only with a USDC fee), the route's accounts…]`, and the route's instruction data after the signature in the instruction data. The input account is the vault's wrapped SOL account (SOL) or its USDC account; the output account is the vault's wrapped SOL account (for SOL), the vault's USDC account (USDC into the vault) or the destination's own token account.

What the program checks on a swap, besides the signed fields:

- the swap program is the built-in one; the input and output accounts are the ones above;
- any other token account of the vault in the route (Jupiter passes some through as stops between hops, at most four) holds exactly the same afterwards, still belongs to the vault, with no delegate and no close authority;
- for SOL, the amount goes from the vault into its wrapped SOL account first;
- after the swap: at most the amount left the input, at least the minimum arrived in the output, and the vault's accounts still belong to it with no delegate and no close authority;
- wrapped SOL accounts are closed again, back into the vault; their rent goes to whoever brings the order, who made them in the same transaction;
- the limits: 1 SOL out of the vault (amount and SOL fees), or 100 USDC (amount and USDC fee).

The route is not signed: whoever brings the order picks it when it runs. It can only fail (then nothing moves and the order number is not used) or give at least the signed minimum.

## Burning a token

An order can name a token (Token or Token-2022) and an amount to burn. The relayer then passes the vault's associated token account for that mint, the mint and the token program after the destination (after the platform account, if the order pays one). The program checks that the token account belongs to the vault and holds at least the burn, then burns it with the vault as the signer. The burn is signed like everything else: a relayer can neither skip it nor lower it, and an order that burns can not run without the token accounts.

A close that burns also empties the vault's token account: the burn first, then what is left goes to the destination's own associated token account for that mint (the relayer passes it last, and may make it first in the same transaction), and the vault's token account is closed. Its rent goes to whoever brings the close, which pays for the destination's token account when it has to be made.

Vaults made before version 2 (20,560 bytes, without the key hash) still run orders that burn nothing.

## The 1 SOL limit

For now one order takes at most 1 SOL out of a vault, amount, relayer fee and platform fee together; an order that sends or swaps USDC takes at most 100 USDC (amount and USDC fee). A close order takes at most 1 SOL plus the vault's own rent deposit; a vault holding more is emptied with send orders first. The program refuses anything bigger (error 17). The limit will be raised once the program has been used and reviewed for longer.

## Closing a vault

A close order (kind `2`) sends everything the vault holds, its rent included, to the destination, minus the relayer fee (and the platform fee, if any). A 16-byte record stays at the vault address: byte 0 is `2` (closed) and bytes 8–15 hold the next order number. It keeps a tiny rent of its own (about 0.0004 SOL at today's rate).

That record is why closing is safe: if the same key opens the vault again later, the order numbers carry on from where they stopped, so no order signed before the close can ever run.

## Why each field is there

- **Program, network and vault** stop an order from being used anywhere else: on another vault, on another program, or on devnet versus mainnet.
- **Order number** stops replays. The vault keeps its next number, so each order runs once, and orders run in the order they were signed. A refused order does not use up its number.
- **Expires** stops a relayer from holding an order and sending it much later.
- **Destination, amount and fee** are signed, so a relayer cannot change where the SOL goes or raise its own fee. Changing any byte breaks the signature.

## What a relayer can and cannot do

A relayer can choose not to send an order. Anyone else can send the same signed order instead, and the fee goes to whoever sends it.

A relayer cannot change any field, use the order twice, use it on another vault, or sign its own orders for your vault: the program only accepts the key locked in the vault when it was made.

For a swap, the relayer builds the route and may add instructions before the order, such as making the accounts a route needs from the vault that it cannot make itself (its own empty token account for the token bought, Pump's per-buyer volume account). Those run with the relayer's own SOL; nothing in them can sign for the vault, and the program still checks what left the vault and what arrived.

## Sending to a new address

Solana refuses to leave a brand-new account holding less than its rent minimum (about 0.00033 SOL today). An order that sends less than that to an address that holds nothing yet fails, and its number is not used up.

## Instruction data

- `GrowVault` (three times): `2 | bump | sha256(public key)`
- `LockVault`: `0 | bump | public key (1,312 bytes)`
- `Execute`: `1 | order (158, 238 or 279 bytes) | signature (2,420 bytes) | swap route data (swaps only)`

An `Execute` instruction is 2,659 to 2,700 bytes (plus a swap's route), so it is sent as a v1 transaction (up to 4,096 bytes, live on mainnet since September 2026). `sdk/order.mjs` builds all of these.
