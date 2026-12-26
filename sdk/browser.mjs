// The SDK as one browser module, for apps that hold the player's ML-DSA key themselves (the Brainblox bunker).
// Built into web/openrelay-sdk.js by tools/build-web.mjs; the app copies that file as it is.
export { NETWORK, KIND, MAX_PER_ORDER, VAULT_LEN, ORDER_LEN, ORDER_LENS, VERSION, vaultFor, encodeOrder, signOrder, decodeOrder, vaultState, nextOrderNumber, tokenAccountFor, burnPart, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from './order.mjs'
export { yardMemo, parseYardMemo, postToYard, readYard, edgenetKey, YARD, EDGENET } from './yard.mjs'
