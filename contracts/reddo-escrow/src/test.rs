#![cfg(test)]
extern crate std;
use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::token::{StellarAssetClient, TokenClient};

const WINDOW: u32 = 10;
const DEADLINE: u32 = 100;

struct Ctx<'a> {
    env: Env,
    c: ReddoEscrowClient<'a>,
    tok: TokenClient<'a>,
    buyer: Address,
    prov: Address,
    sk: SigningKey,
}

fn setup<'a>() -> Ctx<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let tok = TokenClient::new(&env, &sac.address());
    let mint = StellarAssetClient::new(&env, &sac.address());
    let buyer = Address::generate(&env);
    let prov = Address::generate(&env);
    mint.mint(&buyer, &1_000);
    mint.mint(&prov, &500);
    let cid = env.register(ReddoEscrow, (WINDOW,));
    let c = ReddoEscrowClient::new(&env, &cid);
    let sk = SigningKey::from_bytes(&[7u8; 32]);
    let key = BytesN::from_array(&env, &sk.verifying_key().to_bytes());
    c.register_provider(&prov, &key, &tok.address, &300);
    env.ledger().set_sequence_number(1);
    Ctx { env, c, tok, buyer, prov, sk }
}

fn vecof(b: &Bytes) -> std::vec::Vec<u8> {
    (0..b.len()).map(|i| b.get(i).unwrap()).collect()
}

fn terms(env: &Env, status: u32, resp: [u8; 32]) -> Terms {
    Terms { deadline_ledger: DEADLINE, expected_status: status, expected_response_hash: BytesN::from_array(env, &resp) }
}

fn deposit(x: &Ctx, t: &Terms, nonce: u64) -> u64 {
    let h = terms_hash(&x.env, 100, t);
    x.c.deposit(&x.buyer, &x.prov, &x.tok.address, &100, &h, &nonce, t)
}

fn receipt(x: &Ctx, t: &Terms, status: u32, resp: [u8; 32]) -> Receipt {
    Receipt {
        terms_hash: terms_hash(&x.env, 100, t),
        response_hash: BytesN::from_array(&x.env, &resp),
        status,
        timestamp: 1_700_000_000,
    }
}

fn sign(x: &Ctx, id: u64, r: &Receipt) -> BytesN<64> {
    let msg = vecof(&receipt_message(&x.env, id, r));
    BytesN::from_array(&x.env, &x.sk.sign(&msg).to_bytes())
}

#[test]
fn happy_path_release_after_contest_window() {
    let x = setup();
    let t = terms(&x.env, 200, [9u8; 32]);
    let id = deposit(&x, &t, 1);
    assert_eq!(x.tok.balance(&x.buyer), 900);
    assert_eq!(x.c.escrow_of(&x.buyer, &1), Some(id));
    assert_eq!(x.c.escrow_of(&x.buyer, &2), None);
    let r = receipt(&x, &t, 200, [9u8; 32]);
    x.c.deliver(&id, &r, &sign(&x, id, &r));
    assert_eq!(x.c.try_release(&id), Err(Ok(Error::ContestWindowOpen)));
    x.env.ledger().set_sequence_number(1 + WINDOW);
    x.c.release(&id);
    assert_eq!(x.tok.balance(&x.prov), 200 + 100);
    let p = x.c.get_provider(&x.prov);
    assert_eq!((p.served, p.refunded, p.violations), (1, 0, 0));
    assert_eq!(x.c.get_escrow(&id).state, State::Released);
}

#[test]
fn timeout_refund_by_anyone() {
    let x = setup();
    let t = terms(&x.env, 200, [0u8; 32]);
    let id = deposit(&x, &t, 1);
    assert_eq!(x.c.try_refund(&id), Err(Ok(Error::DeadlineNotPassed)));
    x.env.ledger().set_sequence_number(DEADLINE + 1);
    x.c.refund(&id);
    assert_eq!(x.tok.balance(&x.buyer), 1_000);
    assert_eq!(x.c.get_provider(&x.prov).refunded, 1);
    // late receipt cannot resurrect it
    let r = receipt(&x, &t, 200, [1u8; 32]);
    assert_eq!(x.c.try_deliver(&id, &r, &sign(&x, id, &r)), Err(Ok(Error::BadState)));
}

#[test]
fn violation_hash_mismatch_refunds_and_slashes() {
    let x = setup();
    let t = terms(&x.env, 200, [9u8; 32]);
    let id = deposit(&x, &t, 1);
    let r = receipt(&x, &t, 200, [8u8; 32]); // garbage: wrong response hash
    x.c.deliver(&id, &r, &sign(&x, id, &r));
    x.env.ledger().set_sequence_number(1 + WINDOW);
    assert_eq!(x.c.try_release(&id), Err(Ok(Error::NotConforming)));
    let slashed = x.c.claim_violation(&id);
    assert_eq!(slashed, 100);
    assert_eq!(x.tok.balance(&x.buyer), 1_000 + 100); // refund + slash
    let p = x.c.get_provider(&x.prov);
    assert_eq!((p.bond, p.violations, p.served), (200, 1, 0));
}

#[test]
fn violation_non_2xx_status() {
    let x = setup();
    let t = terms(&x.env, 200, [0u8; 32]);
    let id = deposit(&x, &t, 1);
    let r = receipt(&x, &t, 500, [1u8; 32]);
    x.c.deliver(&id, &r, &sign(&x, id, &r));
    x.c.claim_violation(&id);
    assert_eq!(x.c.get_provider(&x.prov).violations, 1);
}

#[test]
fn conforming_receipt_is_not_a_violation() {
    let x = setup();
    let t = terms(&x.env, 200, [0u8; 32]);
    let id = deposit(&x, &t, 1);
    let r = receipt(&x, &t, 200, [1u8; 32]);
    x.c.deliver(&id, &r, &sign(&x, id, &r));
    assert_eq!(x.c.try_claim_violation(&id), Err(Ok(Error::NotViolation)));
}

#[test]
fn double_claim_rejected() {
    let x = setup();
    let t = terms(&x.env, 200, [9u8; 32]);
    let id = deposit(&x, &t, 1);
    let r = receipt(&x, &t, 200, [8u8; 32]);
    x.c.deliver(&id, &r, &sign(&x, id, &r));
    x.c.claim_violation(&id);
    assert_eq!(x.c.try_claim_violation(&id), Err(Ok(Error::BadState)));
    assert_eq!(x.c.try_release(&id), Err(Ok(Error::BadState)));
    assert_eq!(x.c.try_refund(&id), Err(Ok(Error::BadState)));
    // double release
    let t2 = terms(&x.env, 200, [0u8; 32]);
    let id2 = deposit(&x, &t2, 2);
    let r2 = receipt(&x, &t2, 200, [1u8; 32]);
    x.c.deliver(&id2, &r2, &sign(&x, id2, &r2));
    x.env.ledger().set_sequence_number(1 + WINDOW);
    x.c.release(&id2);
    assert_eq!(x.c.try_release(&id2), Err(Ok(Error::BadState)));
}

#[test]
#[should_panic]
fn replay_receipt_from_other_escrow_fails() {
    let x = setup();
    let t = terms(&x.env, 200, [0u8; 32]);
    let id1 = deposit(&x, &t, 1);
    let id2 = deposit(&x, &t, 2); // identical terms
    let r = receipt(&x, &t, 200, [1u8; 32]);
    let sig1 = sign(&x, id1, &r);
    x.c.deliver(&id1, &r, &sig1);
    x.c.deliver(&id2, &r, &sig1); // signature is bound to escrow id 1 -> bad signature
}

#[test]
fn replay_nonce_rejected() {
    let x = setup();
    let t = terms(&x.env, 200, [0u8; 32]);
    deposit(&x, &t, 1);
    let h = terms_hash(&x.env, 100, &t);
    assert_eq!(
        x.c.try_deposit(&x.buyer, &x.prov, &x.tok.address, &100, &h, &1, &t),
        Err(Ok(Error::NonceUsed))
    );
}

#[test]
#[should_panic]
fn bad_signature_rejected() {
    let x = setup();
    let t = terms(&x.env, 200, [0u8; 32]);
    let id = deposit(&x, &t, 1);
    let r = receipt(&x, &t, 200, [1u8; 32]);
    let other = SigningKey::from_bytes(&[8u8; 32]);
    let msg = vecof(&receipt_message(&x.env, id, &r));
    let bad = BytesN::from_array(&x.env, &other.sign(&msg).to_bytes());
    x.c.deliver(&id, &r, &bad);
}

#[test]
fn tampered_terms_rejected() {
    let x = setup();
    let t = terms(&x.env, 200, [0u8; 32]);
    let h = terms_hash(&x.env, 100, &t);
    let mut t2 = t.clone();
    t2.expected_status = 201;
    assert_eq!(
        x.c.try_deposit(&x.buyer, &x.prov, &x.tok.address, &100, &h, &1, &t2),
        Err(Ok(Error::TermsMismatch))
    );
}

#[test]
fn wrong_caller_needs_auth() {
    // No mocked auths: deposit without the buyer's authorization must fail.
    let env = Env::default();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let cid = env.register(ReddoEscrow, (WINDOW,));
    let c = ReddoEscrowClient::new(&env, &cid);
    let buyer = Address::generate(&env);
    let prov = Address::generate(&env);
    let t = Terms { deadline_ledger: 100, expected_status: 200, expected_response_hash: BytesN::from_array(&env, &[0; 32]) };
    let h = terms_hash(&env, 100, &t);
    assert!(c.try_deposit(&buyer, &prov, &sac.address(), &100, &h, &1, &t).is_err());
    assert!(c.try_register_provider(&prov, &BytesN::from_array(&env, &[1; 32]), &sac.address(), &0).is_err());
}
