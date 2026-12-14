#![no_std]
// THROWAWAY SPIKE: proves one signed auth entry covers deposit() + nested token transfer.
use soroban_sdk::{contract, contractimpl, token, Address, Env};

#[contract]
pub struct SpikeDeposit;

#[contractimpl]
impl SpikeDeposit {
    pub fn deposit(env: Env, buyer: Address, token: Address, amount: i128) -> i128 {
        buyer.require_auth();
        token::Client::new(&env, &token).transfer(&buyer, &env.current_contract_address(), &amount);
        token::Client::new(&env, &token).balance(&env.current_contract_address())
    }
}
