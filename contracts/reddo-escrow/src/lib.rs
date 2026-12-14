#![no_std]
//! reddo-escrow: buyer funds are escrowed; the provider's own ed25519-signed receipt decides
//! release (conforming receipt), refund (no receipt by deadline) or violation (bad receipt,
//! which also slashes the provider's bond). No admin, no oracle.
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, token, Address, Bytes, BytesN, Env,
};

const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND: u32 = 600_000;
const TERMS_TAG: &[u8] = b"REDDO-TERMS-1";
const RECEIPT_TAG: &[u8] = b"REDDO-RECEIPT-1";

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BadAmount = 1,
    ProviderExists = 2,
    UnknownProvider = 3,
    TermsMismatch = 4,
    NonceUsed = 5,
    UnknownEscrow = 6,
    BadState = 7,
    DeadlinePassed = 8,
    DeadlineNotPassed = 9,
    ReceiptTermsMismatch = 10,
    ContestWindowOpen = 11,
    NotViolation = 12,
    NotConforming = 13,
    BadDeadline = 14,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    ContestWindow,
    NextId,
    Provider(Address),
    Escrow(u64),
    Nonce(Address, u64),
    Receipt(u64),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Provider {
    pub key: BytesN<32>,
    pub bond_token: Address,
    pub bond: i128,
    pub served: u32,
    pub refunded: u32,
    pub violations: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum State {
    Open,
    Delivered,
    Released,
    Refunded,
    Violated,
}

/// Terms committed at deposit time. `terms_hash` = sha256 of the canonical encoding (see `terms_hash`).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub deadline_ledger: u32,
    pub expected_status: u32,
    /// All zero bytes = no expected response hash committed.
    pub expected_response_hash: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub terms_hash: BytesN<32>,
    pub response_hash: BytesN<32>,
    pub status: u32,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub buyer: Address,
    pub provider: Address,
    pub token: Address,
    pub amount: i128,
    pub terms_hash: BytesN<32>,
    pub terms: Terms,
    pub state: State,
    pub delivered_ledger: u32,
}

#[contract]
pub struct ReddoEscrow;

fn put_u32(b: &mut Bytes, v: u32) {
    b.extend_from_array(&v.to_be_bytes());
}
fn put_u64(b: &mut Bytes, v: u64) {
    b.extend_from_array(&v.to_be_bytes());
}

/// sha256("REDDO-TERMS-1" || amount(i128 BE) || deadline(u32 BE) || status(u32 BE) || resp_hash(32))
pub fn terms_hash(env: &Env, amount: i128, t: &Terms) -> BytesN<32> {
    let mut b = Bytes::from_slice(env, TERMS_TAG);
    b.extend_from_array(&amount.to_be_bytes());
    put_u32(&mut b, t.deadline_ledger);
    put_u32(&mut b, t.expected_status);
    b.extend_from_array(&t.expected_response_hash.to_array());
    env.crypto().sha256(&b).into()
}

/// "REDDO-RECEIPT-1" || escrow_id(u64 BE) || terms_hash || response_hash || status(u32 BE) || timestamp(u64 BE)
pub fn receipt_message(env: &Env, escrow_id: u64, r: &Receipt) -> Bytes {
    let mut b = Bytes::from_slice(env, RECEIPT_TAG);
    put_u64(&mut b, escrow_id);
    b.extend_from_array(&r.terms_hash.to_array());
    b.extend_from_array(&r.response_hash.to_array());
    put_u32(&mut b, r.status);
    put_u64(&mut b, r.timestamp);
    b
}

fn load_provider(env: &Env, p: &Address) -> Result<Provider, Error> {
    let k = Key::Provider(p.clone());
    let v: Provider = env.storage().persistent().get(&k).ok_or(Error::UnknownProvider)?;
    env.storage().persistent().extend_ttl(&k, TTL_THRESHOLD, TTL_EXTEND);
    Ok(v)
}
fn save_provider(env: &Env, p: &Address, v: &Provider) {
    let k = Key::Provider(p.clone());
    env.storage().persistent().set(&k, v);
    env.storage().persistent().extend_ttl(&k, TTL_THRESHOLD, TTL_EXTEND);
}
fn load_escrow(env: &Env, id: u64) -> Result<Escrow, Error> {
    let k = Key::Escrow(id);
    let v: Escrow = env.storage().persistent().get(&k).ok_or(Error::UnknownEscrow)?;
    env.storage().persistent().extend_ttl(&k, TTL_THRESHOLD, TTL_EXTEND);
    Ok(v)
}
fn save_escrow(env: &Env, id: u64, e: &Escrow) {
    let k = Key::Escrow(id);
    env.storage().persistent().set(&k, e);
    env.storage().persistent().extend_ttl(&k, TTL_THRESHOLD, TTL_EXTEND);
}

/// Objective check: 2xx status, equal to the committed status, and (if committed) equal response hash.
fn conforms(e: &Escrow, r: &Receipt) -> bool {
    let ok_status = r.status >= 200 && r.status < 300 && r.status == e.terms.expected_status;
    let zero = BytesN::from_array(&r.response_hash.env(), &[0u8; 32]);
    let ok_hash = e.terms.expected_response_hash == zero || e.terms.expected_response_hash == r.response_hash;
    ok_status && ok_hash
}

#[contractimpl]
impl ReddoEscrow {
    pub fn __constructor(env: Env, contest_window: u32) {
        env.storage().instance().set(&Key::ContestWindow, &contest_window);
        env.storage().instance().set(&Key::NextId, &1u64);
    }

    /// Provider registers its receipt-signing key and locks a bond (slashable).
    pub fn register_provider(
        env: Env,
        provider: Address,
        key: BytesN<32>,
        bond_token: Address,
        bond: i128,
    ) -> Result<(), Error> {
        provider.require_auth();
        if bond < 0 {
            return Err(Error::BadAmount);
        }
        if env.storage().persistent().has(&Key::Provider(provider.clone())) {
            return Err(Error::ProviderExists);
        }
        if bond > 0 {
            token::Client::new(&env, &bond_token).transfer(&provider, &env.current_contract_address(), &bond);
        }
        save_provider(&env, &provider, &Provider { key, bond_token, bond, served: 0, refunded: 0, violations: 0 });
        Ok(())
    }

    /// Buyer escrows `amount`. One buyer auth entry covers this call and the nested token transfer.
    #[allow(clippy::too_many_arguments)]
    pub fn deposit(
        env: Env,
        buyer: Address,
        provider: Address,
        token: Address,
        amount: i128,
        terms_hash_arg: BytesN<32>,
        nonce: u64,
        terms: Terms,
    ) -> Result<u64, Error> {
        buyer.require_auth();
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        load_provider(&env, &provider)?;
        if terms.deadline_ledger <= env.ledger().sequence() {
            return Err(Error::BadDeadline);
        }
        if terms_hash(&env, amount, &terms) != terms_hash_arg {
            return Err(Error::TermsMismatch);
        }
        let nk = Key::Nonce(buyer.clone(), nonce);
        if env.storage().persistent().has(&nk) {
            return Err(Error::NonceUsed);
        }

        token::Client::new(&env, &token).transfer(&buyer, &env.current_contract_address(), &amount);

        let id: u64 = env.storage().instance().get(&Key::NextId).unwrap_or(1);
        env.storage().instance().set(&Key::NextId, &(id + 1));
        env.storage().persistent().set(&nk, &id);
        env.storage().persistent().extend_ttl(&nk, TTL_THRESHOLD, TTL_EXTEND);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        save_escrow(
            &env,
            id,
            &Escrow {
                buyer,
                provider,
                token,
                amount,
                terms_hash: terms_hash_arg,
                terms,
                state: State::Open,
                delivered_ledger: 0,
            },
        );
        Ok(id)
    }

    /// Anyone may submit the provider's signed receipt (the signature is the authorization).
    pub fn deliver(env: Env, escrow_id: u64, receipt: Receipt, sig: BytesN<64>) -> Result<(), Error> {
        let mut e = load_escrow(&env, escrow_id)?;
        if e.state != State::Open {
            return Err(Error::BadState);
        }
        if env.ledger().sequence() > e.terms.deadline_ledger {
            return Err(Error::DeadlinePassed);
        }
        if receipt.terms_hash != e.terms_hash {
            return Err(Error::ReceiptTermsMismatch);
        }
        let p = load_provider(&env, &e.provider)?;
        let msg = receipt_message(&env, escrow_id, &receipt);
        env.crypto().ed25519_verify(&p.key, &msg, &sig); // traps on bad signature
        e.state = State::Delivered;
        e.delivered_ledger = env.ledger().sequence();
        let rk = Key::Receipt(escrow_id);
        env.storage().persistent().set(&rk, &receipt);
        env.storage().persistent().extend_ttl(&rk, TTL_THRESHOLD, TTL_EXTEND);
        save_escrow(&env, escrow_id, &e);
        Ok(())
    }

    /// Pays the provider once the contest window has passed and the receipt conforms. Anyone may call.
    pub fn release(env: Env, escrow_id: u64) -> Result<(), Error> {
        let mut e = load_escrow(&env, escrow_id)?;
        if e.state != State::Delivered {
            return Err(Error::BadState);
        }
        let window: u32 = env.storage().instance().get(&Key::ContestWindow).unwrap_or(0);
        if env.ledger().sequence() < e.delivered_ledger + window {
            return Err(Error::ContestWindowOpen);
        }
        let r: Receipt = env.storage().persistent().get(&Key::Receipt(escrow_id)).ok_or(Error::BadState)?;
        if !conforms(&e, &r) {
            return Err(Error::NotConforming);
        }
        token::Client::new(&env, &e.token).transfer(&env.current_contract_address(), &e.provider, &e.amount);
        let mut p = load_provider(&env, &e.provider)?;
        p.served += 1;
        save_provider(&env, &e.provider, &p);
        e.state = State::Released;
        save_escrow(&env, escrow_id, &e);
        Ok(())
    }

    /// No receipt by the deadline: refund the buyer. Anyone may call.
    pub fn refund(env: Env, escrow_id: u64) -> Result<(), Error> {
        let mut e = load_escrow(&env, escrow_id)?;
        if e.state != State::Open {
            return Err(Error::BadState);
        }
        if env.ledger().sequence() <= e.terms.deadline_ledger {
            return Err(Error::DeadlineNotPassed);
        }
        token::Client::new(&env, &e.token).transfer(&env.current_contract_address(), &e.buyer, &e.amount);
        let mut p = load_provider(&env, &e.provider)?;
        p.refunded += 1;
        save_provider(&env, &e.provider, &p);
        e.state = State::Refunded;
        save_escrow(&env, escrow_id, &e);
        Ok(())
    }

    /// Signed receipt shows non-2xx / wrong status / response-hash mismatch: refund the buyer and
    /// slash min(bond, amount) of the provider's bond to the buyer. Anyone may call.
    pub fn claim_violation(env: Env, escrow_id: u64) -> Result<i128, Error> {
        let mut e = load_escrow(&env, escrow_id)?;
        if e.state != State::Delivered {
            return Err(Error::BadState);
        }
        let r: Receipt = env.storage().persistent().get(&Key::Receipt(escrow_id)).ok_or(Error::BadState)?;
        if conforms(&e, &r) {
            return Err(Error::NotViolation);
        }
        token::Client::new(&env, &e.token).transfer(&env.current_contract_address(), &e.buyer, &e.amount);
        let mut p = load_provider(&env, &e.provider)?;
        let slash = if p.bond < e.amount { p.bond } else { e.amount };
        if slash > 0 {
            token::Client::new(&env, &p.bond_token).transfer(&env.current_contract_address(), &e.buyer, &slash);
            p.bond -= slash;
        }
        p.violations += 1;
        save_provider(&env, &e.provider, &p);
        e.state = State::Violated;
        save_escrow(&env, escrow_id, &e);
        Ok(slash)
    }

    pub fn get_provider(env: Env, provider: Address) -> Result<Provider, Error> {
        load_provider(&env, &provider)
    }
    pub fn get_escrow(env: Env, escrow_id: u64) -> Result<Escrow, Error> {
        load_escrow(&env, escrow_id)
    }
    /// Escrow id created by `buyer` with `nonce` (lets a buyer recover its escrow even if the HTTP response never arrived).
    pub fn escrow_of(env: Env, buyer: Address, nonce: u64) -> Option<u64> {
        env.storage().persistent().get(&Key::Nonce(buyer, nonce))
    }
    pub fn get_receipt(env: Env, escrow_id: u64) -> Option<Receipt> {
        env.storage().persistent().get(&Key::Receipt(escrow_id))
    }
    pub fn contest_window(env: Env) -> u32 {
        env.storage().instance().get(&Key::ContestWindow).unwrap_or(0)
    }
}

#[cfg(test)]
mod test;
