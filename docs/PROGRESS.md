# Progress
- [x] Repo scaffold (pnpm workspace, Cargo workspace)
- [x] Spike: nested-auth deposit on testnet (spike/)
- [x] Spike: facilitator scheme registration (docs/SPIKE.md)
- [x] Contract + tests (11 pass)
- [x] Testnet deploy (docs/DEPLOYMENTS.md)
- [x] Facilitator (exact + reddo; strict verify; 8 live tests)
- [x] SDK (reddoGate, reddoFetch)
- [x] CLI demo (docs/DEMO_RUN.md)
- [x] (NICE) web page (apps/demo-web, verified on phone viewport)
- [x] README
- [x] Static recorded-run page, DEMO_FAST mode, repo hygiene
- [ ] Demo script + submission checklist (owner writes separately)

## Test summary
- `cargo test`: 11 passed, 0 failed (happy path, timeout refund, violation hash-mismatch, violation non-2xx, conforming-not-violation, double claim/release, replay receipt, replay nonce, bad signature, tampered terms, wrong caller/auth).
- `pnpm --filter reddo-sdk test`: 8 live-testnet facilitator tests (needs `.env` from `pnpm run deploy:testnet`; skipped on a clean clone): accepts good deposit; rejects wrong amount, wrong escrow contract, wrong payTo, plain token transfer, extra sub-invocation, fee above cap; settles on-chain.
- Clean-clone check: `pnpm install && cargo test` verified from a fresh clone of `main`.
