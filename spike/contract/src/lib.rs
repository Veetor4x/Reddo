#![no_std]
use soroban_sdk::{contract, contractimpl, token, Address, Env};

#[contract]
pub struct Spike;

#[contractimpl]
impl Spike {
    pub fn deposit(env: Env, buyer: Address, token: Address, amount: i128) {
        buyer.require_auth(); // one auth entry must cover the nested transfer below
        token::Client::new(&env, &token).transfer(&buyer, &env.current_contract_address(), &amount);
    }
}
