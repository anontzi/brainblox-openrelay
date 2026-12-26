// Where the program lives on each network. A program ID is filled in once it is deployed (see DEPLOY.md).
// For testing, the page also takes ?network=, ?rpc=, ?program= and ?yard= (an Edgenet RPC URL) in its address.
export const NETWORKS = {
  devnet: { label: 'Devnet', rpc: 'https://api.devnet.solana.com', program: 'eyr2uY8wPpvnEhGXC8knQF67HUWJgN1jJwNhM1s7kdm', chain: 'solana:devnet', explorer: '?cluster=devnet' },
  mainnet: { label: 'Mainnet', rpc: 'https://relay.brainblox.world/mainnet/rpc', relayer: 'https://relay.brainblox.world/mainnet', program: '3Uf6QVa2hbpDzVLyTTcvVvw7HiXgga1PGhz1owVCa743', chain: 'solana:mainnet', explorer: '' },
}
