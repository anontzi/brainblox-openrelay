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
//!                  data: 1 | order (158 bytes, see ORDER.md) | ML-DSA-44 signature over the order (2,420 bytes)
//!   Refuses the order unless: it names this program, this network and this vault; its number is the
//!   vault's next order number; it has not expired; the destination account is the one in the order;
//!   and the signature verifies with the vault's key. Then it moves the amount to the destination and
//!   the fee to the relayer, and the vault's next order number goes up by one, so it can never run again.
#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    instruction::{Seed, Signer},
    log::sol_log,
    no_allocator, nostd_panic_handler, program_entrypoint,
    program_error::ProgramError,
    pubkey::{create_program_address, Pubkey},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, CreateAccount, Transfer};
use solana_ml_dsa::ml_dsa_44::{PreparedVerifyingKey, Signature, VerifyingKey, PUBLIC_KEY_LEN, SIGNATURE_LEN};

program_entrypoint!(process, 4);
no_allocator!();
nostd_panic_handler!();

/// The first bytes of every order.
pub const DOMAIN: &[u8; 19] = b"brainblox-openrelay";
pub const VERSION: u8 = 1;
/// 1 = devnet, 2 = mainnet. Built in, and part of every signed order.
#[cfg(feature = "mainnet")]
pub const NETWORK: u8 = 2;
#[cfg(not(feature = "mainnet"))]
pub const NETWORK: u8 = 1;

pub const ORDER_LEN: usize = 158;
/// The only order kind so far: send SOL from the vault to the destination.
pub const KIND_SEND_SOL: u8 = 1;

const PREPARED: usize = PreparedVerifyingKey::<false>::BYTE_LEN;
/// Vault data: prepared key | state (1 = ready) | bump | 6 spare bytes | next order number (u64 LE).
pub const VAULT_LEN: usize = PREPARED + 16;
const STATE: usize = PREPARED;
const BUMP: usize = PREPARED + 1;
const NEXT: usize = PREPARED + 8;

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
        if len >= VAULT_LEN || vault.try_borrow_data()?.get(STATE).copied().unwrap_or(0) == 1 {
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
    let key = VerifyingKey::<false>::ref_from_bytes(public_key).map_err(|_| Fail::BadInstruction)?;
    let prepared = PreparedVerifyingKey::<false>::mut_from_bytes(&mut bytes[..PREPARED]).map_err(|_| Fail::NotAVault)?;
    key.prepare_into(prepared);
    bytes[STATE] = 1;
    bytes[BUMP] = data[0];
    bytes[NEXT..NEXT + 8].copy_from_slice(&0u64.to_le_bytes());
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
    let [relayer, vault, destination, ..] = accounts else { return Err(Fail::BadAccounts.into()) };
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
    if order[101] != KIND_SEND_SOL {
        return Err(Fail::UnknownKind.into());
    }
    if &order[102..134] != destination.key().as_ref() {
        return Err(Fail::WrongDestination.into());
    }
    let amount = u64_at(order, 134);
    let fee = u64_at(order, 142);

    if !vault.is_owned_by(program_id) || vault.data_len() != VAULT_LEN {
        return Err(Fail::NotAVault.into());
    }
    {
        let mut bytes = vault.try_borrow_mut_data()?;
        if bytes[STATE] != 1 {
            return Err(Fail::NotAVault.into());
        }
        if number != u64_at(&bytes, NEXT) {
            return Err(Fail::WrongOrderNumber.into());
        }
        if Clock::get()?.unix_timestamp > expires {
            return Err(Fail::Expired.into());
        }
        let prepared = PreparedVerifyingKey::<false>::ref_from_bytes(&bytes[..PREPARED]).map_err(|_| Fail::NotAVault)?;
        let signature = Signature::ref_from_bytes(signature).map_err(|_| Fail::BadInstruction)?;
        prepared.verify(order, signature).map_err(|_| Fail::BadSignature)?;
        // Used up: the same order can never run again.
        bytes[NEXT..NEXT + 8].copy_from_slice(&(number + 1).to_le_bytes());
    }

    let total = amount.checked_add(fee).ok_or(Fail::NotEnoughFunds)?;
    let keep = Rent::get()?.minimum_balance(VAULT_LEN);
    if vault.lamports().saturating_sub(keep) < total {
        return Err(Fail::NotEnoughFunds.into());
    }
    *vault.try_borrow_mut_lamports()? -= total;
    *destination.try_borrow_mut_lamports()? += amount;
    *relayer.try_borrow_mut_lamports()? += fee;
    sol_log("openrelay | order carried out");
    Ok(())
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
