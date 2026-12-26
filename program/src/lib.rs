//! Brainblox open relay: post-quantum vaults on Solana.
//!
//! A vault holds SOL (and, from version 3 orders, USDC) and answers to one ML-DSA-44 (FIPS 204) key, locked in when the vault is made.
//! The owner signs orders offline. Anyone (a relayer) can bring an order on chain and pay the Ed25519
//! transaction fee; this program checks the ML-DSA signature before any lamport moves, and pays the
//! relayer the fee written in the order.
//!
//! Instructions
//! - 2 GrowVault    accounts: [payer (signer, writable), vault (writable), system program]
//!                  data: 2 | bump u8 | sha256(ML-DSA-44 public key) (32 bytes)
//!   The vault is the PDA ["vault", sha256(public key)]. A prepared key is 20,544 bytes and Solana lets a
//!   program grow an account by 10,240 bytes per instruction, so the vault is made in three GrowVault
//!   steps (all in one transaction). Works even if someone already sent SOL to the vault address.
//! - 0 LockVault    accounts: [payer (signer, writable), vault (writable)]
//!                  data: 0 | bump u8 | ML-DSA-44 public key (1,312 bytes)
//!   Once the vault is full size, prepares the key into it. Only the key whose sha256 made the address
//!   fits, and once locked it can never change.
//! - 1 Execute      accounts: [relayer (signer, writable), vault (writable), destination (writable)]
//!                  when the order pays a platform fee, then: [platform account (writable)]
//!                  when the order burns a token, then: [vault token account (writable), mint (writable), token program]
//!                  and for a close with tokens left (always, in version 3): [destination's token account (writable)]
//!                  then, for version 3 orders, the accounts of their kind (see ORDER.md)
//!                  data: 1 | order (238 or 279 bytes, see ORDER.md) | ML-DSA-44 signature over the order (2,420 bytes)
//!                        | for a swap: the swap program's instruction data (the route, not signed)
//!   Refuses the order unless: it names this program, this network and this vault; its number is the
//!   vault's next order number; it has not expired; the destination account is the one in the order;
//!   and the signature verifies with the vault's key. Then it moves the amount to the destination and
//!   the fee to the relayer, and the vault's next order number goes up by one, so it can never run again.
//!   A close order (kind 2) sends everything to the destination instead and leaves a 16-byte record
//!   with the next order number; opening the vault again with the same key carries that number on.
//!   For now an order takes at most 1 SOL (amount and fee together) or 100 USDC; a close takes at most 1 SOL
//!   plus the vault's rent.
//!   An order can also pay a platform fee in SOL to an address it names (the app the order was made in),
//!   signed like the relayer fee.
//!   An order can also name a token and an amount to burn from the vault's token account (Token or Token-2022),
//!   signed like everything else, so nobody can skip it or change it. A close burns that amount, then sends
//!   what is left of the token to the destination's own token account and closes the vault's token account;
//!   that account's rent goes to whoever brings the close (it pays for the destination's token account when
//!   one has to be made first).
//!   Version 3 orders also cover USDC (the vault's second token) and swaps:
//!   - kind 3 sends USDC from the vault's USDC account to the destination's;
//!   - kind 4 swaps SOL or USDC from the vault through one built-in swap program (Jupiter on mainnet), for at
//!     least the signed minimum of the token in the order, into the destination's token account, or into the
//!     vault itself for SOL <-> USDC. Whoever brings the order picks the route; this program measures what
//!     left the vault and what arrived, and refuses anything else;
//!   - a version 3 close also empties the vault's USDC account into the destination's and closes it.

#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    cpi::{invoke_signed, slice_invoke_signed},
    instruction::{AccountMeta, Instruction, Seed, Signer},
    log::sol_log,
    no_allocator, nostd_panic_handler, program_entrypoint,
    program_error::ProgramError,
    pubkey::{create_program_address, find_program_address, Pubkey},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, CreateAccount, Transfer};
use solana_ml_dsa::ml_dsa_44::{PreparedVerifyingKey, Signature, VerifyingKey, PUBLIC_KEY_LEN, SIGNATURE_LEN};

// Up to 64 accounts: a swap passes its whole route through.
program_entrypoint!(process, 64);

// Read by explorers and by `solana-verify`; the same facts are published with the Program Metadata program.
solana_security_txt::security_txt! {
    name: "Brainblox open relay",
    project_url: "https://brainblox.world",
    contacts: "link:https://github.com/anontzi/brainblox-openrelay/issues,twitter:@brainbloxsol",
    policy: "https://github.com/anontzi/brainblox-openrelay/blob/main/SECURITY.md",
    preferred_languages: "en",
    source_code: "https://github.com/anontzi/brainblox-openrelay",
    auditors: "None"
}
no_allocator!();
nostd_panic_handler!();

/// The first bytes of every order.
pub const DOMAIN: &[u8; 19] = b"brainblox-openrelay";
/// The newest order version this program reads (it reads versions 2 and 3).
pub const VERSION: u8 = 3;
/// 1 = devnet, 2 = mainnet. Built in, and part of every signed order.
#[cfg(feature = "mainnet")]
pub const NETWORK: u8 = 2;
#[cfg(not(feature = "mainnet"))]
pub const NETWORK: u8 = 1;

pub const ORDER_LEN: usize = 238;
/// Version 3 orders (send USDC, swaps) add 41 bytes: what leaves the vault, the token a swap buys and a USDC fee.
pub const ORDER_LEN_V3: usize = 279;
/// Order kind 1: send `amount` SOL from the vault to the destination.
pub const KIND_SEND_SOL: u8 = 1;
/// Order kind 2: close the vault. Everything it holds, its rent included, goes to the destination
/// (minus the relayer fee). A 16-byte record stays behind with the next order number, so orders signed
/// before the close can never run again, even if the same key opens the vault again later.
pub const KIND_CLOSE: u8 = 2;
/// Order kind 3 (version 3): send `amount` USDC from the vault's USDC account to the destination's.
pub const KIND_SEND_USDC: u8 = 3;
/// Order kind 4 (version 3): swap `amount` SOL or USDC from the vault through the swap program, for at least
/// `minimum received` of the token named in the order, into the destination's token account (or the vault).
pub const KIND_SWAP: u8 = 4;
/// What a closed vault keeps: byte 0 = 2 (closed), bytes 8..16 = next order number.
pub const CLOSED_LEN: usize = 16;
const CLOSED: u8 = 2;
/// The most one order can take out of a vault for now, amount and relayer fee together: 1 SOL.
/// A close order may also take the vault's own rent deposit back on top of this.
pub const MAX_PER_ORDER: u64 = 1_000_000_000;
/// The most USDC one order can take out of a vault for now (amount and USDC fee together): 100 USDC.
pub const MAX_USDC_PER_ORDER: u64 = 100_000_000;
const USDC_DECIMALS: u8 = 6;
const TOKEN_ACCOUNT_LEN: usize = 165;

/// The second token a vault holds, besides SOL. On mainnet: USDC. The devnet build uses a test mint.
#[cfg(feature = "mainnet")]
pub const USDC: Pubkey = pinocchio_pubkey::pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
#[cfg(not(feature = "mainnet"))]
pub const USDC: Pubkey = pinocchio_pubkey::pubkey!("6BT3AzqDYsoGP1nE8REENJeR46mJSSSCCMs1VpFdy6Z9");
/// The only program a swap goes through. On mainnet: Jupiter's aggregator. The devnet build uses a test swap program.
#[cfg(feature = "mainnet")]
pub const SWAP_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
#[cfg(not(feature = "mainnet"))]
pub const SWAP_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("58KLKg3dpXa3Yf9UWHJZk79XC7qSzrHtoWaVWYJFMhjB");
const RENT_SYSVAR: Pubkey = pinocchio_pubkey::pubkey!("SysvarRent111111111111111111111111111111111");
const WSOL: Pubkey = pinocchio_pubkey::pubkey!("So11111111111111111111111111111111111111112");
const ATA_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const PREPARED: usize = PreparedVerifyingKey::<false>::BYTE_LEN;
/// Vault data: prepared key | sha256(public key) | state (1 = ready) | bump | 6 spare bytes | next order number (u64 LE).
pub const VAULT_LEN: usize = PREPARED + 48;
const HASH: usize = PREPARED;
const STATE: usize = PREPARED + 32;
const BUMP: usize = PREPARED + 33;
const NEXT: usize = PREPARED + 40;
/// Vaults made before the token burn have no key hash: prepared key | state | bump | 6 spare | next. They still
/// run orders that burn nothing; an order that burns needs a vault made since.
const OLD_VAULT_LEN: usize = PREPARED + 16;

/// The two token programs a burn can go through.
const TOKEN_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

#[repr(u32)]
enum Fail {
    BadInstruction = 1,
    BadAccounts,
    WrongVaultAddress,
    VaultExists,
    NotAVault,
    WrongDomain,
    WrongNetwork,
    WrongProgram,
    WrongVault,
    UnknownKind,
    WrongDestination,
    WrongOrderNumber,
    Expired,
    BadSignature,
    NotEnoughFunds,
    BadOrder,
    TooBig,
    BadTokenAccounts,
    NotEnoughTokens,
    BadSwap,
    TooLittleOut,
}
impl From<Fail> for ProgramError {
    fn from(f: Fail) -> Self {
        ProgramError::Custom(f as u32)
    }
}

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    match data.split_first() {
        Some((0, rest)) => lock_vault(program_id, accounts, rest),
        Some((2, rest)) => grow_vault(program_id, accounts, rest),
        Some((1, rest)) => execute(program_id, accounts, rest),
        _ => Err(Fail::BadInstruction.into()),
    }
}

/// Solana's limit on how much a program can grow an account in one instruction.
const GROW_STEP: usize = 10_240;

fn grow_vault(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [payer, vault, _system, ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    if data.len() != 1 + 32 || !payer.is_signer() || !vault.is_writable() {
        return Err(Fail::BadInstruction.into());
    }
    let bump = [data[0]];
    let hash = &data[1..33];
    check_address(program_id, vault, hash, bump[0])?;
    let seeds = [Seed::from(b"vault"), Seed::from(hash), Seed::from(&bump)];
    let signer = [Signer::from(&seeds)];

    let size = if !vault.is_owned_by(program_id) {
        if vault.lamports() == 0 {
            let rent = Rent::get()?.minimum_balance(GROW_STEP);
            CreateAccount { from: payer, to: vault, lamports: rent, space: GROW_STEP as u64, owner: program_id }.invoke_signed(&signer)?;
        } else {
            // Someone sent SOL here before the vault was made: keep it and take the account.
            Allocate { account: vault, space: GROW_STEP as u64 }.invoke_signed(&signer)?;
            Assign { account: vault, owner: program_id }.invoke_signed(&signer)?;
        }
        GROW_STEP
    } else {
        let len = vault.data_len();
        let open = len >= 16 && vault.try_borrow_data()?[len - 16] == 1 && (len == VAULT_LEN || len == OLD_VAULT_LEN);
        if len >= VAULT_LEN || open || vault.try_borrow_data()?.get(STATE).copied().unwrap_or(0) == 1 {
            return Err(Fail::VaultExists.into());
        }
        let next = (len + GROW_STEP).min(VAULT_LEN);
        vault.resize(next)?;
        next
    };
    let short = Rent::get()?.minimum_balance(size).saturating_sub(vault.lamports());
    if short > 0 {
        Transfer { from: payer, to: vault, lamports: short }.invoke()?;
    }
    Ok(())
}

fn lock_vault(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [payer, vault, ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    if data.len() != 1 + PUBLIC_KEY_LEN || !payer.is_signer() || !vault.is_writable() {
        return Err(Fail::BadInstruction.into());
    }
    let public_key = &data[1..];
    let mut hash = [0u8; 32];
    sha256(public_key, &mut hash);
    check_address(program_id, vault, &hash, data[0])?;
    if !vault.is_owned_by(program_id) || vault.data_len() != VAULT_LEN {
        return Err(Fail::NotAVault.into());
    }
    let mut bytes = vault.try_borrow_mut_data()?;
    if bytes[STATE] == 1 {
        return Err(Fail::VaultExists.into());
    }
    // A vault opened again after a close carries on its order numbers.
    let next = if bytes[0] == CLOSED { u64_at(&bytes, 8) } else { 0 };
    let key = VerifyingKey::<false>::ref_from_bytes(public_key).map_err(|_| Fail::BadInstruction)?;
    let prepared = PreparedVerifyingKey::<false>::mut_from_bytes(&mut bytes[..PREPARED]).map_err(|_| Fail::NotAVault)?;
    key.prepare_into(prepared);
    bytes[HASH..HASH + 32].copy_from_slice(&hash);
    bytes[STATE] = 1;
    bytes[BUMP] = data[0];
    bytes[NEXT..NEXT + 8].copy_from_slice(&next.to_le_bytes());
    sol_log("openrelay | vault ready, ML-DSA-44 key locked");
    Ok(())
}

fn check_address(program_id: &Pubkey, vault: &AccountInfo, hash: &[u8], bump: u8) -> ProgramResult {
    let address = create_program_address(&[b"vault", hash, &[bump]], program_id).map_err(|_| Fail::WrongVaultAddress)?;
    if &address != vault.key() {
        return Err(Fail::WrongVaultAddress.into());
    }
    Ok(())
}

fn execute(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [relayer, vault, destination, rest @ ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    if data.len() < 20 {
        return Err(Fail::BadInstruction.into());
    }
    // The version byte says how long the order is: version 2 (238 bytes) or version 3 (279 bytes).
    let order_len = match data[19] {
        2 => ORDER_LEN,
        3 => ORDER_LEN_V3,
        _ => return Err(Fail::WrongDomain.into()),
    };
    let v3 = order_len == ORDER_LEN_V3;
    if data.len() < order_len + SIGNATURE_LEN || (!v3 && data.len() != order_len + SIGNATURE_LEN) {
        return Err(Fail::BadInstruction.into());
    }
    if !relayer.is_signer() || !relayer.is_writable() || !vault.is_writable() || !destination.is_writable() {
        return Err(Fail::BadAccounts.into());
    }
    let order = &data[..order_len];
    let signature = &data[order_len..order_len + SIGNATURE_LEN];
    // A swap order carries the swap route after the signature (built by whoever brings it, not signed).
    let route_data = &data[order_len + SIGNATURE_LEN..];

    // What the order says (layout in ORDER.md)
    if &order[0..19] != DOMAIN {
        return Err(Fail::WrongDomain.into());
    }
    if order[20] != NETWORK {
        return Err(Fail::WrongNetwork.into());
    }
    if &order[21..53] != program_id.as_ref() {
        return Err(Fail::WrongProgram.into());
    }
    if &order[53..85] != vault.key().as_ref() {
        return Err(Fail::WrongVault.into());
    }
    let number = u64_at(order, 85);
    let expires = i64::from_le_bytes(order[93..101].try_into().unwrap());
    let kind = order[101];
    let known = kind == KIND_SEND_SOL || kind == KIND_CLOSE || (v3 && (kind == KIND_SEND_USDC || kind == KIND_SWAP));
    if !known {
        return Err(Fail::UnknownKind.into());
    }
    if &order[102..134] != destination.key().as_ref() {
        return Err(Fail::WrongDestination.into());
    }
    let to_vault = destination.key() == vault.key();
    let amount = u64_at(order, 134);
    let fee = u64_at(order, 142);
    let min_out = u64_at(order, 150);
    if kind == KIND_CLOSE && amount != 0 {
        return Err(Fail::BadOrder.into());
    }
    let burn_mint = &order[158..190];
    let burn = u64_at(order, 190);
    if burn == 0 && burn_mint.iter().any(|&x| x != 0) {
        return Err(Fail::BadOrder.into());
    }
    let platform_key = &order[198..230];
    let platform_fee = u64_at(order, 230);
    if platform_fee == 0 && platform_key.iter().any(|&x| x != 0) {
        return Err(Fail::BadOrder.into());
    }
    // Version 3: what leaves the vault (0 SOL, 1 USDC), the token a swap buys (zeros: SOL) and a fee in USDC.
    let (input_usdc, out_mint, token_fee) = if v3 {
        let input = order[238];
        if input > 1 {
            return Err(Fail::BadOrder.into());
        }
        (input == 1, &order[239..271], u64_at(order, 271))
    } else {
        (false, &[0u8; 32][..], 0)
    };
    let out_sol = out_mint.iter().all(|&x| x == 0);
    match kind {
        KIND_SEND_SOL | KIND_CLOSE => {
            if input_usdc || !out_sol || token_fee != 0 || to_vault || (v3 && min_out != 0) || !route_data.is_empty() {
                return Err(Fail::BadOrder.into());
            }
        }
        KIND_SEND_USDC => {
            if !input_usdc || !out_sol || min_out != 0 || to_vault || !route_data.is_empty() {
                return Err(Fail::BadOrder.into());
            }
        }
        _ => {
            // A swap: SOL -> USDC or any token, USDC -> SOL or any token. Into the vault only SOL <-> USDC.
            let bad_out = if input_usdc { out_mint == USDC.as_ref() } else { out_sol };
            let bad_vault = to_vault && if input_usdc { !out_sol } else { out_mint != USDC.as_ref() };
            if min_out == 0 || bad_out || bad_vault || out_mint == WSOL.as_ref() || (!input_usdc && token_fee != 0) || route_data.is_empty() {
                return Err(Fail::BadOrder.into());
            }
        }
    }
    let (platform, rest) = if platform_fee > 0 {
        let [p, more @ ..] = rest else { return Err(Fail::BadAccounts.into()) };
        if p.key().as_ref() != platform_key || !p.is_writable() {
            return Err(Fail::WrongDestination.into());
        }
        (Some(p), more)
    } else {
        (None, rest)
    };
    let fees = fee.checked_add(platform_fee).ok_or(Fail::NotEnoughFunds)?;

    let len = vault.data_len();
    if !vault.is_owned_by(program_id) || (len != VAULT_LEN && len != OLD_VAULT_LEN) {
        return Err(Fail::NotAVault.into());
    }
    if (burn > 0 || v3) && len != VAULT_LEN {
        return Err(Fail::BadTokenAccounts.into());
    }
    // The header is the last 16 bytes in both layouts: state | bump | 6 spare | next order number.
    let (state_at, bump_at, next_at) = (len - 16, len - 15, len - 8);
    let mut hash = [0u8; 32];
    let bump;
    {
        let mut bytes = vault.try_borrow_mut_data()?;
        if bytes[state_at] != 1 {
            return Err(Fail::NotAVault.into());
        }
        if number != u64_at(&bytes, next_at) {
            return Err(Fail::WrongOrderNumber.into());
        }
        if Clock::get()?.unix_timestamp > expires {
            return Err(Fail::Expired.into());
        }
        let prepared = PreparedVerifyingKey::<false>::ref_from_bytes(&bytes[..PREPARED]).map_err(|_| Fail::NotAVault)?;
        let signature = Signature::ref_from_bytes(signature).map_err(|_| Fail::BadInstruction)?;
        prepared.verify(order, signature).map_err(|_| Fail::BadSignature)?;
        if len == VAULT_LEN {
            hash.copy_from_slice(&bytes[HASH..HASH + 32]);
        }
        bump = bytes[bump_at];
        // Used up: the same order can never run again.
        bytes[next_at..next_at + 8].copy_from_slice(&(number + 1).to_le_bytes());
    }
    // The per-order limits: 1 SOL out of the vault, or 100 USDC.
    let sol_out = if (kind == KIND_SEND_SOL || kind == KIND_SWAP) && !input_usdc { amount.checked_add(fees).ok_or(Fail::TooBig)? } else { fees };
    if kind != KIND_CLOSE && sol_out > MAX_PER_ORDER {
        return Err(Fail::TooBig.into());
    }
    if input_usdc && amount.checked_add(token_fee).ok_or(Fail::TooBig)? > MAX_USDC_PER_ORDER {
        return Err(Fail::TooBig.into());
    }
    let bump_b = [bump];
    let seeds = [Seed::from(b"vault"), Seed::from(&hash), Seed::from(&bump_b)];
    let signer = [Signer::from(&seeds)];

    // The token burn first (it needs the vault's full data for its signer seeds), then the rest.
    let mut rest = rest;
    if burn > 0 {
        let [vault_token, mint, token_program, more @ ..] = rest else { return Err(Fail::BadTokenAccounts.into()) };
        rest = more;
        let tp = token_program.key();
        if (*tp != TOKEN_PROGRAM && *tp != TOKEN_2022_PROGRAM) || mint.key().as_ref() != burn_mint {
            return Err(Fail::BadTokenAccounts.into());
        }
        let held = token_account(vault_token, tp, mint.key(), vault.key())?;
        if held < burn {
            return Err(Fail::NotEnoughTokens.into());
        }
        token_burn(token_program, vault_token, mint, vault, burn, &signer)?;
        if kind == KIND_CLOSE {
            // Version 3 always passes the destination's token account; version 2 only when tokens are left.
            let dest_token = if v3 {
                let [d, more @ ..] = rest else { return Err(Fail::BadTokenAccounts.into()) };
                rest = more;
                Some(d)
            } else {
                rest.first()
            };
            let left = held - burn;
            if left > 0 {
                let dest_token = dest_token.ok_or(Fail::BadTokenAccounts)?;
                token_account(dest_token, tp, mint.key(), destination.key())?;
                let decimals = mint.try_borrow_data()?.get(44).copied().ok_or(Fail::BadTokenAccounts)?;
                token_transfer(token_program, vault_token, mint, dest_token, vault, left, decimals, &signer)?;
            }
            // The token account's rent goes to whoever brings the close: it pays for the
            // destination's token account when that has to be made in the same transaction.
            token_close(token_program, vault_token, relayer, vault, &signer)?;
        }
    }

    match kind {
        KIND_CLOSE => close(vault, destination, relayer, platform, rest, v3, len, number, fee, platform_fee, &signer),
        KIND_SEND_SOL => {
            let keep = Rent::get()?.minimum_balance(len);
            if vault.lamports().saturating_sub(keep) < sol_out {
                return Err(Fail::NotEnoughFunds.into());
            }
            *vault.try_borrow_mut_lamports()? -= sol_out;
            *destination.try_borrow_mut_lamports()? += amount;
            pay_fees(relayer, platform, fee, platform_fee)?;
            sol_log("openrelay | order carried out");
            Ok(())
        }
        KIND_SEND_USDC => {
            let [token_program, vault_usdc, usdc_mint, dest_usdc, more @ ..] = rest else { return Err(Fail::BadTokenAccounts.into()) };
            if *token_program.key() != TOKEN_PROGRAM || *usdc_mint.key() != USDC || *vault_usdc.key() != ata(vault.key(), &USDC) {
                return Err(Fail::BadTokenAccounts.into());
            }
            let held = token_account(vault_usdc, &TOKEN_PROGRAM, &USDC, vault.key())?;
            if held < amount + token_fee {
                return Err(Fail::NotEnoughTokens.into());
            }
            token_account(dest_usdc, &TOKEN_PROGRAM, &USDC, destination.key())?;
            token_transfer(token_program, vault_usdc, usdc_mint, dest_usdc, vault, amount, USDC_DECIMALS, &signer)?;
            if token_fee > 0 {
                let relayer_usdc = more.first().ok_or(Fail::BadTokenAccounts)?;
                token_account(relayer_usdc, &TOKEN_PROGRAM, &USDC, relayer.key())?;
                token_transfer(token_program, vault_usdc, usdc_mint, relayer_usdc, vault, token_fee, USDC_DECIMALS, &signer)?;
            }
            let keep = Rent::get()?.minimum_balance(len);
            if vault.lamports().saturating_sub(keep) < fees {
                return Err(Fail::NotEnoughFunds.into());
            }
            *vault.try_borrow_mut_lamports()? -= fees;
            pay_fees(relayer, platform, fee, platform_fee)?;
            sol_log("openrelay | USDC sent");
            Ok(())
        }
        _ => {
            let s = Swap { amount, min_out, input_usdc, out_mint, out_sol, to_vault, token_fee, fees, len };
            swap(vault, destination, relayer, platform, rest, route_data, &s, fee, platform_fee, &signer)
        }
    }
}

fn pay_fees(relayer: &AccountInfo, platform: Option<&AccountInfo>, fee: u64, platform_fee: u64) -> ProgramResult {
    *relayer.try_borrow_mut_lamports()? += fee;
    if let Some(p) = platform {
        *p.try_borrow_mut_lamports()? += platform_fee;
    }
    Ok(())
}

/// A close: version 3 also empties the vault's USDC account into the destination's and closes it, and closes
/// the vault's wrapped SOL account if there is one; then everything in SOL goes to the destination.
#[allow(clippy::too_many_arguments)]
fn close(vault: &AccountInfo, destination: &AccountInfo, relayer: &AccountInfo, platform: Option<&AccountInfo>, rest: &[AccountInfo], v3: bool, len: usize, number: u64, fee: u64, platform_fee: u64, signer: &[Signer]) -> ProgramResult {
    if v3 {
        let [token_program, vault_usdc, usdc_mint, dest_usdc, vault_wsol, ..] = rest else { return Err(Fail::BadTokenAccounts.into()) };
        if *token_program.key() != TOKEN_PROGRAM || *usdc_mint.key() != USDC || *vault_usdc.key() != ata(vault.key(), &USDC) || *vault_wsol.key() != ata(vault.key(), &WSOL) {
            return Err(Fail::BadTokenAccounts.into());
        }
        if vault_usdc.is_owned_by(&TOKEN_PROGRAM) {
            let held = token_account(vault_usdc, &TOKEN_PROGRAM, &USDC, vault.key())?;
            if held > 0 {
                token_account(dest_usdc, &TOKEN_PROGRAM, &USDC, destination.key())?;
                token_transfer(token_program, vault_usdc, usdc_mint, dest_usdc, vault, held, USDC_DECIMALS, signer)?;
            }
            token_close(token_program, vault_usdc, relayer, vault, signer)?;
        }
        if vault_wsol.is_owned_by(&TOKEN_PROGRAM) {
            token_account(vault_wsol, &TOKEN_PROGRAM, &WSOL, vault.key())?;
            // Wrapped SOL comes back as SOL, then goes out with the rest.
            token_close(token_program, vault_wsol, vault, vault, signer)?;
        }
    }
    {
        let mut bytes = vault.try_borrow_mut_data()?;
        bytes[0] = CLOSED;
        bytes[1..8].fill(0);
        bytes[8..16].copy_from_slice(&(number + 1).to_le_bytes());
    }
    let rent = Rent::get()?;
    let fees = fee + platform_fee;
    // a close takes everything out: at most 1 SOL plus the vault's own rent deposit
    let out = vault.lamports().saturating_sub(rent.minimum_balance(CLOSED_LEN));
    if out > MAX_PER_ORDER + rent.minimum_balance(len) + if v3 { rent.minimum_balance(TOKEN_ACCOUNT_LEN) } else { 0 } {
        return Err(Fail::TooBig.into());
    }
    if out < fees {
        return Err(Fail::NotEnoughFunds.into());
    }
    vault.resize(CLOSED_LEN)?;
    *vault.try_borrow_mut_lamports()? -= out;
    *destination.try_borrow_mut_lamports()? += out - fees;
    pay_fees(relayer, platform, fee, platform_fee)?;
    sol_log("openrelay | vault closed, everything sent");
    Ok(())
}

struct Swap<'a> {
    amount: u64,
    min_out: u64,
    input_usdc: bool,
    out_mint: &'a [u8],
    out_sol: bool,
    to_vault: bool,
    token_fee: u64,
    fees: u64,
    len: usize,
}

/// The most accounts a swap route can pass to the swap program.
const MAX_ROUTE: usize = 48;
/// The most other token accounts of the vault a route may pass through (they must come out unchanged).
const MAX_PASSING: usize = 4;

/// A swap through the swap program (Jupiter on mainnet). The vault signs for the swap; this program measures what left
/// the vault and what arrived, and checks that any other vault token account the route passes through comes out
/// unchanged, so the route itself is not trusted.
/// Accounts: [token program, input account, output account, swap program, rent sysvar, (USDC mint, relayer's USDC account
/// when the order pays a USDC fee), route accounts...].
#[allow(clippy::too_many_arguments)]
fn swap(vault: &AccountInfo, destination: &AccountInfo, relayer: &AccountInfo, platform: Option<&AccountInfo>, rest: &[AccountInfo], route_data: &[u8], s: &Swap, fee: u64, platform_fee: u64, signer: &[Signer]) -> ProgramResult {
    let [token_program, input, output, swap_program, rent_sysvar, rest @ ..] = rest else { return Err(Fail::BadTokenAccounts.into()) };
    let (fee_accounts, route) = if s.token_fee > 0 {
        let [mint, to, more @ ..] = rest else { return Err(Fail::BadTokenAccounts.into()) };
        (Some((mint, to)), more)
    } else {
        (None, rest)
    };
    if *token_program.key() != TOKEN_PROGRAM || *swap_program.key() != SWAP_PROGRAM || *rent_sysvar.key() != RENT_SYSVAR || route.len() > MAX_ROUTE {
        return Err(Fail::BadSwap.into());
    }
    let wsol_ata = ata(vault.key(), &WSOL);
    let usdc_ata = ata(vault.key(), &USDC);
    // The input: the vault's wrapped SOL account or its USDC account.
    let (in_mint, in_ata) = if s.input_usdc { (&USDC, &usdc_ata) } else { (&WSOL, &wsol_ata) };
    if input.key() != in_ata {
        return Err(Fail::BadTokenAccounts.into());
    }
    token_account(input, &TOKEN_PROGRAM, in_mint, vault.key())?;
    // The output: SOL lands in the vault's wrapped SOL account first; a token lands in the vault's USDC
    // account (into the vault) or straight in the destination's own token account.
    let out_owner = if s.out_sol {
        if output.key() != &wsol_ata {
            return Err(Fail::BadTokenAccounts.into());
        }
        token_account(output, &TOKEN_PROGRAM, &WSOL, vault.key())?;
        vault.key()
    } else if s.to_vault {
        if output.key() != &usdc_ata {
            return Err(Fail::BadTokenAccounts.into());
        }
        token_account(output, &TOKEN_PROGRAM, &USDC, vault.key())?;
        vault.key()
    } else {
        let tp = output.owner();
        if *tp != TOKEN_PROGRAM && *tp != TOKEN_2022_PROGRAM {
            return Err(Fail::BadTokenAccounts.into());
        }
        let mut m = [0u8; 32];
        m.copy_from_slice(s.out_mint);
        token_account(output, tp, &m, destination.key())?;
        destination.key()
    };
    // Other token accounts of the vault in the route (Jupiter passes some through as stops between hops): each is
    // noted now and must hold exactly the same afterwards, with no delegate and no close authority.
    let mut passing: [Option<(&AccountInfo, u64)>; MAX_PASSING] = [None; MAX_PASSING];
    let mut n_passing = 0;
    for r in route {
        if r.key() == input.key() || r.key() == output.key() {
            continue;
        }
        if (r.is_owned_by(&TOKEN_PROGRAM) || r.is_owned_by(&TOKEN_2022_PROGRAM)) && r.data_len() >= TOKEN_ACCOUNT_LEN && &r.try_borrow_data()?[32..64] == vault.key().as_ref() {
            if passing[..n_passing].iter().any(|p| matches!(p, Some((a, _)) if a.key() == r.key())) {
                continue;
            }
            if n_passing == MAX_PASSING {
                return Err(Fail::BadSwap.into());
            }
            passing[n_passing] = Some((r, token_amount(r)?));
            n_passing += 1;
        }
    }
    let keep = Rent::get()?.minimum_balance(s.len);
    if s.input_usdc {
        if token_amount(input)? < s.amount + s.token_fee {
            return Err(Fail::NotEnoughTokens.into());
        }
    } else {
        // Wrap the SOL: straight from the vault into its wrapped SOL account.
        if vault.lamports().saturating_sub(keep) < s.amount + s.fees {
            return Err(Fail::NotEnoughFunds.into());
        }
        *vault.try_borrow_mut_lamports()? -= s.amount;
        *input.try_borrow_mut_lamports()? += s.amount;
        sync_native(token_program, input, rent_sysvar, vault)?;
    }
    let in_before = token_amount(input)?;
    let out_before = token_amount(output)?;

    // The swap itself: the vault signs, everything else is as the route says.
    let mut metas: [AccountMeta; MAX_ROUTE] = core::array::from_fn(|_| AccountMeta::readonly(vault.key()));
    let mut infos: [&AccountInfo; MAX_ROUTE] = [vault; MAX_ROUTE];
    for (i, r) in route.iter().enumerate() {
        let is_vault = r.key() == vault.key();
        // The vault is writable here too (its lamports may have just changed); only this program can move them.
        metas[i] = AccountMeta::new(r.key(), r.is_writable() || is_vault, is_vault);
        infos[i] = r;
    }
    let ix = Instruction { program_id: swap_program.key(), data: route_data, accounts: &metas[..route.len()] };
    slice_invoke_signed(&ix, &infos[..route.len()], signer)?;

    // What it did: at most the amount out of the input, at least the minimum into the output, nothing else changed.
    let in_after = token_amount(input)?;
    let out_after = token_amount(output)?;
    if in_after > in_before || in_before - in_after > s.amount {
        return Err(Fail::BadSwap.into());
    }
    if out_after < out_before || out_after - out_before < s.min_out {
        return Err(Fail::TooLittleOut.into());
    }
    let got = out_after - out_before;
    untouched(input, vault.key())?;
    if out_owner == vault.key() {
        untouched(output, vault.key())?;
    } else if &output.try_borrow_data()?[32..64] != out_owner.as_ref() {
        return Err(Fail::BadSwap.into());
    }
    for (acc, amount) in passing[..n_passing].iter().flatten() {
        untouched(acc, vault.key())?;
        if token_amount(acc)? != *amount {
            return Err(Fail::BadSwap.into());
        }
    }

    let wsol_rent = Rent::get()?.minimum_balance(TOKEN_ACCOUNT_LEN);
    if !s.input_usdc {
        // Unwrap what is left (normally nothing) back into the vault; the account's rent goes to whoever
        // brings the order, which made the account just before.
        token_close(token_program, input, vault, vault, signer)?;
        *vault.try_borrow_mut_lamports()? -= wsol_rent;
        *relayer.try_borrow_mut_lamports()? += wsol_rent;
    } else if let Some((mint, to)) = fee_accounts {
        if *mint.key() != USDC {
            return Err(Fail::BadTokenAccounts.into());
        }
        token_account(to, &TOKEN_PROGRAM, &USDC, relayer.key())?;
        token_transfer(token_program, input, mint, to, vault, s.token_fee, USDC_DECIMALS, signer)?;
    }
    if s.out_sol {
        // The SOL bought comes out of its wrapped SOL account into the vault, then on to the destination.
        token_close(token_program, output, vault, vault, signer)?;
        *vault.try_borrow_mut_lamports()? -= wsol_rent;
        *relayer.try_borrow_mut_lamports()? += wsol_rent;
        if !s.to_vault {
            *vault.try_borrow_mut_lamports()? -= got;
            *destination.try_borrow_mut_lamports()? += got;
        }
    }
    if vault.lamports().saturating_sub(keep) < s.fees {
        return Err(Fail::NotEnoughFunds.into());
    }
    *vault.try_borrow_mut_lamports()? -= s.fees;
    pay_fees(relayer, platform, fee, platform_fee)?;
    sol_log("openrelay | swap carried out");
    Ok(())
}

/// The associated token account of `owner` for `mint` under the Token program.
fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    find_program_address(&[owner.as_ref(), TOKEN_PROGRAM.as_ref(), mint.as_ref()], &ATA_PROGRAM).0
}

fn token_amount(acc: &AccountInfo) -> Result<u64, ProgramError> {
    let d = acc.try_borrow_data()?;
    if d.len() < TOKEN_ACCOUNT_LEN {
        return Err(Fail::BadTokenAccounts.into());
    }
    Ok(u64_at(&d, 64))
}

/// After a swap: still the same owner, no delegate, no close authority.
fn untouched(acc: &AccountInfo, owner: &Pubkey) -> ProgramResult {
    let d = acc.try_borrow_data()?;
    if d.len() < TOKEN_ACCOUNT_LEN || &d[32..64] != owner.as_ref() || d[72] != 0 || d[129] != 0 {
        return Err(Fail::BadSwap.into());
    }
    Ok(())
}

/// The vault rides along last (the token program reads the account and an optional rent sysvar, and ignores the
/// rest) because its lamports just changed: the runtime checks the balances of the accounts in each cross-program call.
fn sync_native(tp: &AccountInfo, account: &AccountInfo, rent: &AccountInfo, vault: &AccountInfo) -> ProgramResult {
    let data = [17u8]; // SyncNative
    let metas = [AccountMeta::writable(account.key()), AccountMeta::readonly(rent.key()), AccountMeta::writable(vault.key())];
    invoke_signed(&Instruction { program_id: tp.key(), data: &data, accounts: &metas }, &[account, rent, vault], &[])
}

/// Checks a token account (owned by the token program, for this mint and owner) and returns its balance.
fn token_account(acc: &AccountInfo, token_program: &Pubkey, mint: &Pubkey, owner: &Pubkey) -> Result<u64, ProgramError> {
    if !acc.is_owned_by(token_program) || !acc.is_writable() {
        return Err(Fail::BadTokenAccounts.into());
    }
    let d = acc.try_borrow_data()?;
    if d.len() < 165 || &d[0..32] != mint.as_ref() || &d[32..64] != owner.as_ref() {
        return Err(Fail::BadTokenAccounts.into());
    }
    Ok(u64_at(&d, 64))
}

fn token_burn(tp: &AccountInfo, account: &AccountInfo, mint: &AccountInfo, authority: &AccountInfo, amount: u64, signer: &[Signer]) -> ProgramResult {
    let mut data = [0u8; 9];
    data[0] = 8; // Burn
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    let metas = [AccountMeta::writable(account.key()), AccountMeta::writable(mint.key()), AccountMeta::readonly_signer(authority.key())];
    invoke_signed(&Instruction { program_id: tp.key(), data: &data, accounts: &metas }, &[account, mint, authority], signer)
}

#[allow(clippy::too_many_arguments)]
fn token_transfer(tp: &AccountInfo, from: &AccountInfo, mint: &AccountInfo, to: &AccountInfo, authority: &AccountInfo, amount: u64, decimals: u8, signer: &[Signer]) -> ProgramResult {
    let mut data = [0u8; 10];
    data[0] = 12; // TransferChecked
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    data[9] = decimals;
    let metas = [AccountMeta::writable(from.key()), AccountMeta::readonly(mint.key()), AccountMeta::writable(to.key()), AccountMeta::readonly_signer(authority.key())];
    invoke_signed(&Instruction { program_id: tp.key(), data: &data, accounts: &metas }, &[from, mint, to, authority], signer)
}

fn token_close(tp: &AccountInfo, account: &AccountInfo, to: &AccountInfo, authority: &AccountInfo, signer: &[Signer]) -> ProgramResult {
    let data = [9u8]; // CloseAccount
    let metas = [AccountMeta::writable(account.key()), AccountMeta::writable(to.key()), AccountMeta::readonly_signer(authority.key())];
    invoke_signed(&Instruction { program_id: tp.key(), data: &data, accounts: &metas }, &[account, to, authority], signer)
}

fn u64_at(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}

#[cfg(target_os = "solana")]
fn sha256(data: &[u8], out: &mut [u8]) {
    let vals: [&[u8]; 1] = [data];
    unsafe { pinocchio::syscalls::sol_sha256(vals.as_ptr() as *const u8, 1, out.as_mut_ptr()) };
}
#[cfg(not(target_os = "solana"))]
fn sha256(_: &[u8], _: &mut [u8]) {
    unimplemented!("only on chain")
}
