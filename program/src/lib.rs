//! Brainblox open relay: post-quantum vaults on Solana.
//!
//! A vault holds SOL and answers to one ML-DSA-44 (FIPS 204) key, locked in when the vault is made.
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
//!                  and for a close with tokens left: [destination's token account (writable)]
//!                  data: 1 | order (238 bytes, see ORDER.md) | ML-DSA-44 signature over the order (2,420 bytes)
//!   Refuses the order unless: it names this program, this network and this vault; its number is the
//!   vault's next order number; it has not expired; the destination account is the one in the order;
//!   and the signature verifies with the vault's key. Then it moves the amount to the destination and
//!   the fee to the relayer, and the vault's next order number goes up by one, so it can never run again.
//!   A close order (kind 2) sends everything to the destination instead and leaves a 16-byte record
//!   with the next order number; opening the vault again with the same key carries that number on.
//!   For now an order takes at most 1 SOL (amount and fee together); a close takes at most 1 SOL plus the vault's rent.
//!   An order can also pay a platform fee in SOL to an address it names (the app the order was made in),
//!   signed like the relayer fee.
//!   An order can also name a token and an amount to burn from the vault's token account (Token or Token-2022),
//!   signed like everything else, so nobody can skip it or change it. A close burns that amount, then sends
//!   what is left of the token to the destination's own token account and closes the vault's token account;
//!   that account's rent goes to whoever brings the close (it pays for the destination's token account when
//!   one has to be made first).
#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    cpi::invoke_signed,
    instruction::{AccountMeta, Instruction, Seed, Signer},
    log::sol_log,
    no_allocator, nostd_panic_handler, program_entrypoint,
    program_error::ProgramError,
    pubkey::{create_program_address, Pubkey},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, CreateAccount, Transfer};
use solana_ml_dsa::ml_dsa_44::{PreparedVerifyingKey, Signature, VerifyingKey, PUBLIC_KEY_LEN, SIGNATURE_LEN};

program_entrypoint!(process, 8);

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
pub const VERSION: u8 = 2;
/// 1 = devnet, 2 = mainnet. Built in, and part of every signed order.
#[cfg(feature = "mainnet")]
pub const NETWORK: u8 = 2;
#[cfg(not(feature = "mainnet"))]
pub const NETWORK: u8 = 1;

pub const ORDER_LEN: usize = 238;
/// Order kind 1: send `amount` SOL from the vault to the destination.
pub const KIND_SEND_SOL: u8 = 1;
/// Order kind 2: close the vault. Everything it holds, its rent included, goes to the destination
/// (minus the relayer fee). A 16-byte record stays behind with the next order number, so orders signed
/// before the close can never run again, even if the same key opens the vault again later.
pub const KIND_CLOSE: u8 = 2;
/// What a closed vault keeps: byte 0 = 2 (closed), bytes 8..16 = next order number.
pub const CLOSED_LEN: usize = 16;
const CLOSED: u8 = 2;
/// The most one order can take out of a vault for now, amount and relayer fee together: 1 SOL.
/// A close order may also take the vault's own rent deposit back on top of this.
pub const MAX_PER_ORDER: u64 = 1_000_000_000;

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
    if data.len() != ORDER_LEN + SIGNATURE_LEN {
        return Err(Fail::BadInstruction.into());
    }
    if !relayer.is_signer() || !relayer.is_writable() || !vault.is_writable() || !destination.is_writable() {
        return Err(Fail::BadAccounts.into());
    }
    let order = &data[..ORDER_LEN];
    let signature = &data[ORDER_LEN..];

    // What the order says (layout in ORDER.md)
    if &order[0..19] != DOMAIN || order[19] != VERSION {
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
    if kind != KIND_SEND_SOL && kind != KIND_CLOSE {
        return Err(Fail::UnknownKind.into());
    }
    if &order[102..134] != destination.key().as_ref() {
        return Err(Fail::WrongDestination.into());
    }
    let amount = u64_at(order, 134);
    let fee = u64_at(order, 142);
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
    if burn > 0 && len != VAULT_LEN {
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

    // The token part first (it needs the vault's full data for its signer seeds), then the SOL.
    if burn > 0 {
        let [vault_token, mint, token_program, more @ ..] = rest else { return Err(Fail::BadTokenAccounts.into()) };
        let tp = token_program.key();
        if (*tp != TOKEN_PROGRAM && *tp != TOKEN_2022_PROGRAM) || mint.key().as_ref() != burn_mint {
            return Err(Fail::BadTokenAccounts.into());
        }
        let held = token_account(vault_token, tp, mint.key(), vault.key())?;
        if held < burn {
            return Err(Fail::NotEnoughTokens.into());
        }
        let bump_b = [bump];
        let seeds = [Seed::from(b"vault"), Seed::from(&hash), Seed::from(&bump_b)];
        let signer = [Signer::from(&seeds)];
        token_burn(token_program, vault_token, mint, vault, burn, &signer)?;
        if kind == KIND_CLOSE {
            let left = held - burn;
            if left > 0 {
                let dest_token = more.first().ok_or(Fail::BadTokenAccounts)?;
                token_account(dest_token, tp, mint.key(), destination.key())?;
                let decimals = mint.try_borrow_data()?.get(44).copied().ok_or(Fail::BadTokenAccounts)?;
                token_transfer(token_program, vault_token, mint, dest_token, vault, left, decimals, &signer)?;
            }
            // The token account's rent goes to whoever brings the close: it pays for the
            // destination's token account when that has to be made in the same transaction.
            token_close(token_program, vault_token, relayer, vault, &signer)?;
        }
    }

    if kind == KIND_CLOSE {
        {
            let mut bytes = vault.try_borrow_mut_data()?;
            bytes[0] = CLOSED;
            bytes[1..8].fill(0);
            bytes[8..16].copy_from_slice(&(number + 1).to_le_bytes());
        }
        let rent = Rent::get()?;
        // a close takes everything out: at most 1 SOL plus the vault's own rent deposit
        let out = vault.lamports().saturating_sub(rent.minimum_balance(CLOSED_LEN));
        if out > MAX_PER_ORDER + rent.minimum_balance(len) {
            return Err(Fail::TooBig.into());
        }
        if out < fees {
            return Err(Fail::NotEnoughFunds.into());
        }
        vault.resize(CLOSED_LEN)?;
        *vault.try_borrow_mut_lamports()? -= out;
        *destination.try_borrow_mut_lamports()? += out - fees;
        *relayer.try_borrow_mut_lamports()? += fee;
        if let Some(p) = platform {
            *p.try_borrow_mut_lamports()? += platform_fee;
        }
        sol_log("openrelay | vault closed, everything sent");
        return Ok(());
    }

    let total = amount.checked_add(fees).ok_or(Fail::NotEnoughFunds)?;
    if total > MAX_PER_ORDER {
        return Err(Fail::TooBig.into());
    }
    let keep = Rent::get()?.minimum_balance(len);
    if vault.lamports().saturating_sub(keep) < total {
        return Err(Fail::NotEnoughFunds.into());
    }
    *vault.try_borrow_mut_lamports()? -= total;
    *destination.try_borrow_mut_lamports()? += amount;
    *relayer.try_borrow_mut_lamports()? += fee;
    if let Some(p) = platform {
        *p.try_borrow_mut_lamports()? += platform_fee;
    }
    sol_log("openrelay | order carried out");
    Ok(())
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
