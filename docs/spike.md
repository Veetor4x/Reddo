# Step 0 spike results (testnet)

**1. Nested auth: PASS.** `deposit(buyer, token, amount)` calls `buyer.require_auth()` and then the
native-XLM SAC `transfer(buyer, contract, amount)`. The buyer signed ONE auth entry. A different
account (the relayer) was the tx source and fee payer. The tx succeeded.
- Spike contract: `CDLVIQW66PEIJ6E2QTPXCD3DWHEBLQSTLGQUPKCSN77Y5UE667LEP5B2`
- Tx: https://stellar.expert/explorer/testnet/tx/8dce044aed187f64301eda9d267b771dc0bc69a7663540facd6d19890609ea08
- Note: testnet simulation returned credential type `sorobanCredentialsAddressV2` (stellar-sdk 17.5.0).
  `authorizeEntry` handled it. `Operation.invokeContractFunction({ auth })` carries the signed entries.
  Re-simulate after signing, then `assembleTransaction`.

**2. Scheme registration: found.** Facilitator: `new x402Facilitator().register(network, scheme)`.
The scheme object has its own `scheme` string, `caipFamily`, `getExtra`, `getSigners`, `verify`, `settle`.
Client: `SchemeNetworkClient.createPaymentPayload`. Server: `SchemeNetworkServer`.
`RouteConfig.accepts` is `PaymentOption | PaymentOption[]`, so one 402 can offer "exact" and "reddo".

**3. Decision (11 Dec): nested auth works, so we build the NATIVE Reddo scheme.**
Relayer fallback is not needed.

Env notes: the `stellar` CLI (Rust) ignores the sandbox proxy, so deploys go through the JS SDK
(`spike/deploy.mjs`, run with `NODE_USE_ENV_PROXY=1`).
