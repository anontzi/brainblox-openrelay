// The SDK as one browser module, for apps that hold the player's ML-DSA key themselves (the Brainblox bunker).
// Built into web/openrelay-sdk.js by tools/build-web.mjs; the app copies that file as it is.
export { NETWORK, KIND, MAX_PER_ORDER, VAULT_LEN, ORDER_LEN, vaultFor, encodeOrder, signOrder, decodeOrder, vaultState, nextOrderNumber } from './order.mjs'
export { boardMemo, parseBoardMemo, postToBoard, readBoard, edgenetKey, BOARD, EDGENET } from './board.mjs'
