//! Test swap program: stands in for Jupiter in tests and on devnet, where Jupiter does not run.
//! It is not an exchange: whoever builds the route picks the rate. It exists so the vault program's swap
//! checks can be tried, including routes that try to cheat.
//!
//! Instruction: data = in_amount u64 | out_amount u64 | mode u8
//! Accounts: [user (signer), source, destination, pool_in, pool_out, pool authority (PDA ["pool"]), token program, extra...]
//! mode 0: move in_amount from source to pool_in (signed by the user), then out_amount from pool_out to destination.
//! mode 1: like 0, and also approve the pool authority as a delegate on the user's source account.
//! mode 2: like 0, and also move in_amount from the first extra account to pool_in (signed by the user).
//! mode 3: like Jupiter's multi-hop routes: out_amount goes from pool_out to the first extra account (a stop on the
//!         way, owned by the user), then from there to the destination (signed by the user).
//! mode 4: like 0, and also out_amount from the first extra account to the destination (signed by the user).
#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    cpi::invoke_signed,
    instruction::{AccountMeta, Instruction, Seed, Signer},
    no_allocator, nostd_panic_handler, program_entrypoint,
    program_error::ProgramError,
    pubkey::{find_program_address, Pubkey},
    ProgramResult,
};

program_entrypoint!(process, 10);
no_allocator!();
nostd_panic_handler!();

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [user, source, destination, pool_in, pool_out, pool, token_program, extra @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if data.len() != 17 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let in_amount = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let out_amount = u64::from_le_bytes(data[8..16].try_into().unwrap());
    let mode = data[16];
    let (pda, bump) = find_program_address(&[b"pool"], program_id);
    if &pda != pool.key() {
        return Err(ProgramError::InvalidSeeds);
    }
    let b = [bump];
    let seeds = [Seed::from(b"pool"), Seed::from(&b)];
    let signer = [Signer::from(&seeds)];
    transfer(token_program, source, pool_in, user, in_amount, &[])?;
    if mode == 3 {
        let stop = extra.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        transfer(token_program, pool_out, stop, pool, out_amount, &signer)?;
        transfer(token_program, stop, destination, user, out_amount, &[])?;
        return Ok(());
    }
    transfer(token_program, pool_out, destination, pool, out_amount, &signer)?;
    if mode == 1 {
        let mut d = [0u8; 9];
        d[0] = 4; // Approve
        d[1..9].copy_from_slice(&in_amount.to_le_bytes());
        let metas = [AccountMeta::writable(source.key()), AccountMeta::readonly(pool.key()), AccountMeta::readonly_signer(user.key())];
        invoke_signed(&Instruction { program_id: token_program.key(), data: &d, accounts: &metas }, &[source, pool, user], &[])?;
    }
    if mode == 4 {
        let other = extra.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        transfer(token_program, other, destination, user, out_amount, &[])?;
    }
    if mode == 2 {
        let other = extra.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        transfer(token_program, other, pool_in, user, in_amount, &[])?;
    }
    Ok(())
}

fn transfer(tp: &AccountInfo, from: &AccountInfo, to: &AccountInfo, authority: &AccountInfo, amount: u64, signer: &[Signer]) -> ProgramResult {
    let mut d = [0u8; 9];
    d[0] = 3; // Transfer
    d[1..9].copy_from_slice(&amount.to_le_bytes());
    let metas = [AccountMeta::writable(from.key()), AccountMeta::writable(to.key()), AccountMeta::readonly_signer(authority.key())];
    invoke_signed(&Instruction { program_id: tp.key(), data: &d, accounts: &metas }, &[from, to, authority], signer)
}
