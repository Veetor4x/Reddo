# Reddo

**Automatic refunds for x402 agent payments on Stellar.** An agent pays into a Soroban escrow; the provider's own signed receipt decides release or refund. No admin, no oracle, no AI judge.

Built for Stellar Hacks: Full Orbit. Runs on **Stellar testnet** only (no real money).

## How it works

```mermaid
sequenceDiagram
  participant A as Agent (reddoFetch)
  participant P as Provider API (reddoGate)
  participant F as Facilitator (reddo scheme)
  participant E as reddo-escrow (Soroban)
  A->>P: GET /resource
  P-->>A: 402 + terms (price, deadline, status, response hash)
  A->>E: read provider reputation (refuse if too many failures)
  A->>P: retry with ONE signed auth entry (deposit + nested token transfer)
  P->>F: settle
  F->>E: deposit(...) (facilitator pays the fee)
  P-->>A: response
  P->>E: deliver(receipt, ed25519 sig)  (receipt = terms hash, response hash, status, time, bound to escrow id)
  alt conforming receipt
    E-->>P: release() after the contest window
  else bad receipt (non-2xx or hash differs from committed)
    A->>E: claim_violation() -> buyer refunded + part of provider bond slashed
  else no receipt by the deadline
    A->>E: refund() (anyone can call)
  end
```

- **Contract** (`contracts/reddo-escrow`): `register_provider`, `deposit`, `deliver`, `release`, `refund`, `claim_violation`. Verifies the provider's ed25519 receipt on-chain. Keeps per-provider counters (served, refunded, violations) as the reputation source of truth.
- **Native x402 scheme `reddo`** (`packages/sdk`): our own client/facilitator scheme registered next to the official `exact` scheme (`x402Facilitator.register`). The official `exact` facilitator rejects this design (it requires a plain `transfer`, no sub-invocations), hence our own scheme. **We use the native scheme, not the relayer fallback.**
- **Facilitator** (`apps/facilitator`): strict allow-list. It only sponsors `deposit` on **our** escrow contract, with the exact amount, payTo, asset and terms hash, one buyer auth entry whose only sub-invocation is the matching token `transfer`, and a fee under a cap. Anything else is rejected (tests below).
- **SDK** (`packages/sdk`): `reddoGate()` Express middleware for providers, `reddoFetch()` for agents.

## How to run (from a clean clone)

Needs Node 22+, pnpm 10, Rust (stable) with the `wasm32v1-none` target (`rustup target add wasm32v1-none`). Network access to `soroban-testnet.stellar.org` and `friendbot.stellar.org`. No Stellar CLI needed.

```bash
git clone https://github.com/Veetor4x/Reddo && cd Reddo
pnpm install
cargo test                      # 11 contract tests
pnpm run build:contract         # builds the wasm
pnpm run deploy:testnet         # generates throwaway testnet keys into .env, funds them via Friendbot,
                                # deploys the escrow, registers the demo provider (50 XLM bond)
pnpm test                       # contract tests + 8 live-testnet facilitator tests
pnpm demo                       # CLI: agent calls good / garbage / dead endpoints, prints tx links (~2-3 min)
DEMO_FAST=1 pnpm demo           # same, with shorter deadlines + a 1-ledger contest window (~1.5 min)
pnpm web                        # mobile-friendly demo page on http://localhost:4030 (has a Fast mode checkbox)
```

`pnpm run deploy:testnet` deploys two escrow instances (normal, contest window 6 ledgers; and `ESCROW_CONTRACT_ID_FAST`, window 1 ledger) and is idempotent: instances already in `.env` are kept unless `REDEPLOY=1`.

`.env` is git-ignored and only ever holds throwaway testnet keys. `.env.example` lists the variable names.

## Deployed on testnet

Current demo escrow contract: [`CDQ4HINTV7UXLT2QPBGG2GO46Y5SGKJLNYRDNQ2E52OXLQF6DPRDURKQ`](https://stellar.expert/explorer/testnet/contract/CDQ4HINTV7UXLT2QPBGG2GO46Y5SGKJLNYRDNQ2E52OXLQF6DPRDURKQ) (native XLM token `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, contest window 6 ledgers). The `DEMO_FAST` instance (contest window 1 ledger) is `CCSE3MUX5WRUSUPRAIY5SB2KG73ZNRNH54OWNFALK5RCP7XCWVRDFCSQ`. Earlier and superseded instances are listed in [`docs/DEPLOYMENTS.md`](docs/DEPLOYMENTS.md).

Live run of `pnpm demo` (full details in [`docs/DEMO_RUN.md`](docs/DEMO_RUN.md)):

| Endpoint | Outcome | Tx hashes | Provider reputation (served/refunded/violations) |
|---|---|---|---|
| good | paid | deposit `895bcd9f6d2bb3ef9b3b5064513b00a9a5666cf513e1011d0dfb9c3cec0a7414`<br>receipt `7a686a8ed9c01251e2a6f4e3c1c3f37046a3e5d8297051ae489e48fb23598cec`<br>release `afd95368712a275fa0e960a8a9720f03b5c8f0d7de72701f488dc52ebe1f712e` | 0/0/0 → 1/0/0 |
| garbage | violation: refund + 0.1 XLM bond slashed | deposit `e6d76b5d256e3b0257395416911033eca09f14bc05f57a84c5e9362ebcf32666`<br>receipt `2bd02b4e468b5ea60c9259a1778e594d26cc332c6e3e1663e23e7223ab06b7ed`<br>claim `7153a23c33fb4c321ca596946f829f18aab9f234f8b092a52fdb5d02a5515cc7` | 1/0/0 → 1/0/1 (bond 50 → 49.9) |
| dead | auto-refund after deadline | deposit `1515a107274cf420a611f1a69bed8c67309e723b27a5751bbc1baba3e7e67b18`<br>refund `d6086d1c35164fffaccd737c4d8e78a45659c541eca6befb4714d5d1fbfd4d96` | 1/0/1 → 1/1/1 |

Open any hash at `https://stellar.expert/explorer/testnet/tx/<hash>`. A static, key-free copy of this run for judges is in [`apps/recorded-run`](apps/recorded-run) (deployable to Vercel as a static site).

## SDK quickstart

```ts
// Provider (Express)
app.use(reddoGate({ escrow, asset, facilitatorUrl, provider: Keypair.fromSecret(S), receiptSecretHex,
  routes: { "GET /quote": { price: 1_000_000n, deadlineLedgers: 40 } } }));

// Agent
const pay = reddoFetch({ buyer: Keypair.fromSecret(B), escrow, maxFailureRate: 0.5 });
const { body, outcome } = await pay("https://api.example.com/quote"); // refunds are claimed automatically
```

`reddoFetch` reads the provider's on-chain reputation first and refuses providers whose failure rate is too high or whose receipt key does not match the chain. The package is `reddo-sdk` in this workspace (not published to npm). See `apps/demo-provider` for a full provider.

## Tests

- `cargo test`: 11 contract tests (happy path, timeout refund, violation by hash mismatch and by non-2xx, conforming receipt is not a violation, double claim/release, receipt replay on another escrow, nonce replay, bad signature, tampered terms, missing authorization).
- `pnpm --filter reddo-sdk test`: 8 live-testnet tests of the facilitator: accepts a good deposit and settles it on-chain; rejects a wrong amount, wrong escrow contract, wrong payTo, a plain token transfer (not our deposit), an extra sub-invocation smuggled into the auth tree, and a fee above the cap.

## Prior art (honest)

Others have worked on refunds and disputes for x402 and agent payments; we did not invent the category. Each line says what the design relies on:
- **Circle Refund Protocol** (EVM): refunds mediated by an arbiter.
- **Okay3** (ETHGlobal Buenos Aires): escrow plus arbitration agents that decide disputes.
- **x402r** (EVM): payments are held in an escrow contract and an independent arbiter resolves disputes, per its public description ([source](https://www.producthunt.com/posts/1096125)).
- **x402resolve** (Solana, devnet): an oracle-verified quality assessment triggers sliding-scale refunds (0-100%) from an escrow, per its public description ([source](https://github.com/kamiyo-ai/x402resolve)).
- **SLAgent-402** (SKALE): service-level style agreements for x402. *Reported, not independently verified.*
- **x402 Foundation issue #4122 / PR #4124** (Stellar): discussion and a proposal for this on Stellar. *Reported, not independently verified.*

Our difference: refunds are decided from the **provider's own signed receipt**, verified on-chain, with a **slashable provider bond** and **per-provider on-chain reputation counters** ("8004-style": no Stellar 8004 registry was found, so we do not claim compatibility with it). It is the first such design we found on Stellar, which is not a claim that none exists.

**Unlike these, Reddo has no arbiter, so it covers fewer failure types: only objective ones.**

Descriptions of others' work above come from public project pages and may be incomplete or out of date.

## Honest limits

- **Only objective failures are caught on-chain:** no receipt by the deadline, a non-2xx status in the signed receipt, or a response hash that differs from the hash committed in the terms. Subjective quality ("the answer was bad") is not judged.
- The receipt is signed by the provider. A dishonest provider can sign a matching hash for garbage; that is not detectable on-chain. Committing to a deterministic response hash only helps for deterministic resources.
- Bonds cannot be withdrawn in this MVP, and there is no partial-refund ("upto") or agent spend-limit logic.
- The contest window and deadlines are short for the demo (6 ledgers, 12-40 ledgers) and configurable.
- The contract and facilitator are unaudited hackathon code.

## What is mocked / demo-only

- The token is **native testnet XLM**; each call costs 0.1 XLM. No real money.
- The provider is **our own demo provider**; the demo page creates a fresh provider per run (Friendbot-funded, 5 XLM bond) so reputation starts at zero.
- The buyer is a throwaway testnet key in `.env` (or held by the demo page server).
- No real users, traction or metrics. Everything shown is testnet activity created by running this repo.
- `reddoGate` / `reddoFetch` speak the x402 v2 headers (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`) and our facilitator uses `@x402/core`'s `x402Facilitator`, but we do not use `@x402/express` / `@x402/fetch`.

## Spike disclosure

A feasibility spike was run on **11 Dec** on a throwaway contract; **no code reused**. The Day-1 spike (14 Dec) was redone from scratch with new throwaway testnet keys; see [`docs/SPIKE.md`](docs/SPIKE.md) and `spike/` (clearly labelled throwaway). It proved one buyer-signed auth entry authorizes `deposit` plus the nested token transfer: tx `883551eb4decb1b2597daf39f2b5d19930b1373deb693d1a61faaa640495da17`.

## Layout

`contracts/reddo-escrow` · `packages/sdk` · `apps/facilitator` · `apps/demo-provider` · `apps/demo-cli` · `apps/demo-web` · `apps/recorded-run` · `spike/` · `docs/`
