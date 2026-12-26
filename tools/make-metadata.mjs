// Writes the explorer metadata for the program: a Codama IDL (program/idl.json) and a security.txt
// (program/security.json). Both are published on chain with the Program Metadata program, see DEPLOY.md.
//   node tools/make-metadata.mjs <program id> <devnet|mainnet>
import { writeFileSync } from 'node:fs'

const [id = '', network = 'devnet'] = process.argv.slice(2)
if (!id || !['devnet', 'mainnet'].includes(network)) {
  console.error('usage: node tools/make-metadata.mjs <program id> <devnet|mainnet>')
  process.exit(1)
}
const version = JSON.parse(await import('node:fs').then(f => f.readFileSync(new URL('../package.json', import.meta.url)))).version

const u8 = { kind: 'numberTypeNode', format: 'u8', endian: 'le' }
const u64 = { kind: 'numberTypeNode', format: 'u64', endian: 'le' }
const i64 = { kind: 'numberTypeNode', format: 'i64', endian: 'le' }
const key = { kind: 'publicKeyTypeNode' }
const bytes = n => ({ kind: 'fixedSizeTypeNode', size: n, type: { kind: 'bytesTypeNode' } })
const text = n => ({ kind: 'fixedSizeTypeNode', size: n, type: { kind: 'stringTypeNode', encoding: 'utf8' } })
const arg = (name, type, label, skip) => ({ kind: 'instructionArgumentNode', name, type, display: { kind: 'structFieldDisplayNode', label, ...(skip ? { skip: 'always' } : {}) } })
const disc = n => ({
  kind: 'instructionArgumentNode', name: 'discriminator', defaultValueStrategy: 'omitted', type: u8,
  defaultValue: { kind: 'numberValueNode', number: n }, display: { kind: 'structFieldDisplayNode', skip: 'always' },
})
const opt = a => ({ ...a, isOptional: true })
const acct = (name, w, s, label, docs) => ({
  kind: 'instructionAccountNode', name, isWritable: w, isSigner: s, isOptional: false, docs: [docs],
  display: { kind: 'instructionAccountDisplayNode', label },
})
const ix = (name, n, docs, accounts, args, intent, interpolatedIntent) => ({
  kind: 'instructionNode', name, docs: [docs], optionalAccountStrategy: 'programId', accounts,
  arguments: [disc(n), ...args], discriminators: [{ kind: 'fieldDiscriminatorNode', name: 'discriminator', offset: 0 }],
  display: { kind: 'instructionDisplayNode', intent, interpolatedIntent },
})

const payer = acct('payer', true, true, 'Payer', 'Pays for the account; anyone can.')
const vault = (w = true) => acct('vault', w, false, 'Vault', 'The vault: PDA ["vault", sha256(ML-DSA-44 public key)].')

const idl = {
  kind: 'rootNode', standard: 'codama', version: '1.9.2',
  program: {
    kind: 'programNode', name: 'brainbloxOpenrelay', publicKey: id, version,
    docs: ['Brainblox open relay: post-quantum vaults. Orders are signed offline with ML-DSA-44 (FIPS 204), any relayer brings them on chain, and this program checks the signature before any SOL moves. github.com/anontzi/brainblox-openrelay'],
    instructions: [
      ix('growVault', 2, 'Makes or grows the vault account by up to 10,240 bytes. Three in one transaction make a vault.',
        [payer, vault(), acct('systemProgram', false, false, 'System program', 'System program.')],
        [arg('bump', u8, 'Bump', true), arg('publicKeyHash', bytes(32), 'sha256 of the ML-DSA-44 public key')],
        'Make Brainblox vault', 'Make room for Brainblox vault ${accounts.vault}'),
      ix('lockVault', 0, 'Locks the ML-DSA-44 public key into the vault, once. Only the key whose sha256 made the address fits.',
        [payer, vault()],
        [arg('bump', u8, 'Bump', true), arg('publicKey', bytes(1312), 'ML-DSA-44 public key', true)],
        'Lock ML-DSA-44 key in vault', 'Lock a post-quantum ML-DSA-44 key into Brainblox vault ${accounts.vault}'),
      ix('execute', 1, 'Carries out an order signed with the vault\'s ML-DSA-44 key: send SOL (kind 1), close the vault (kind 2), send USDC (kind 3) or swap SOL or USDC through Jupiter for at least a signed minimum (kind 4). The fee goes to the relayer. An order can also pay a platform fee and burn a token from the vault\'s token account; both are signed. Version 3 orders (USDC and swaps) carry more accounts after these, see ORDER.md.',
        [acct('relayer', true, true, 'Relayer', 'Brings the order on chain, pays the Solana fee and gets the order\'s fee.'), vault(), acct('destination', true, false, 'Destination', 'Where the SOL goes, as signed in the order.'),
         opt(acct('platform', true, false, 'Platform', 'Optional: gets the platform fee, as signed in the order.')),
         opt(acct('vaultToken', true, false, 'Vault token account', 'Optional: the vault\'s token account the burn comes from.')),
         opt(acct('burnMint', true, false, 'Burn token', 'Optional: the token the order burns.')),
         opt(acct('tokenProgram', false, false, 'Token program', 'Optional: Token or Token-2022.')),
         opt(acct('destinationToken', true, false, 'Destination token account', 'Optional, close only: the destination\'s own token account for the rest of the token.'))],
        [
          arg('domain', text(19), 'Domain', true), arg('version', u8, 'Order version', true), arg('network', u8, 'Network (1 devnet, 2 mainnet)'),
          arg('program', key, 'Program', true), arg('orderVault', key, 'Vault in the order', true), arg('number', u64, 'Order number'),
          arg('expires', i64, 'Expires (unix seconds)'), arg('kind', u8, 'Kind (1 send SOL, 2 close vault, 3 send USDC, 4 swap)'), arg('orderDestination', key, 'Destination in the order', true),
          arg('amount', u64, 'Amount (lamports)'), arg('fee', u64, 'Relayer fee (lamports)'), arg('minOut', u64, 'Minimum received (swaps)'),
          arg('orderBurnMint', key, 'Burn token in the order (version 2)', true), arg('burn', u64, 'Burn amount (raw token units, version 2)'),
          arg('orderPlatform', key, 'Platform in the order (version 2)', true), arg('platformFee', u64, 'Platform fee (lamports, version 2)'),
          arg('input', u8, 'What leaves the vault (0 SOL, 1 USDC; version 3)'), arg('outMint', key, 'Token a swap buys (all zeros: SOL; version 3)'),
          arg('tokenFee', u64, 'Relayer fee in USDC (raw units, version 3)'),
          arg('signature', bytes(2420), 'ML-DSA-44 signature', true),
        ],
        'Run ML-DSA-44 signed order', 'Order ${data.number} from vault ${accounts.vault} to ${accounts.destination}, signed with ML-DSA-44 and checked on chain'),
    ],
  },
}

const security = {
  name: 'Brainblox open relay',
  logo: 'https://brainblox.world/icon-512.png',
  description: 'Post-quantum vaults on Solana for SOL and USDC, with swaps through Jupiter. Orders are signed offline with ML-DSA-44 (FIPS 204), any relayer brings them on chain, and this program checks the signature before anything moves.',
  notification: network === 'mainnet' ? 'Not audited. One order moves at most 1 SOL or 100 USDC. Keep only what you can afford to lose in a vault.' : 'Test network. Devnet can be reset.',
  sdk: 'https://github.com/anontzi/brainblox-openrelay/tree/main/sdk',
  project_url: 'https://brainblox.world/',
  contacts: ['link:https://github.com/anontzi/brainblox-openrelay/issues', 'twitter:@brainbloxsol'],
  policy: 'https://github.com/anontzi/brainblox-openrelay/blob/main/SECURITY.md',
  preferred_languages: ['en'],
  source_code: 'https://github.com/anontzi/brainblox-openrelay/tree/main/program',
  source_release: `v${version}`,
  auditors: ['None'],
}

writeFileSync(new URL('../program/idl.json', import.meta.url), JSON.stringify(idl, null, 2) + '\n')
writeFileSync(new URL('../program/security.json', import.meta.url), JSON.stringify(security, null, 2) + '\n')
console.log(`program/idl.json and program/security.json written for ${id} (${network})`)
