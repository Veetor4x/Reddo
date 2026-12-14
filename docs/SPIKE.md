# Day-1 spike report (14 Dec 2026)

Feasibility spike run 11 Dec on a throwaway contract; no code reused. This one was redone from scratch with new throwaway testnet keys.

## 1. Nested auth: RESULT = SUCCESS
- Test contract `deposit(buyer, token, amount)` calls `buyer.require_auth()` then the token's `transfer(buyer, self, amount)` (native XLM SAC).
- Simulation returned **one** auth entry for the buyer containing the `deposit` call with the `transfer` as a **sub-invocation**. The buyer signed that single entry (`authorizeEntry`). A separate relayer account was the tx source: it paid the fee and submitted.
- Tx hash (64 chars, verified length): `883551eb4decb1b2597daf39f2b5d19930b1373deb693d1a61faaa640495da17`
- https://stellar.expert/explorer/testnet/tx/883551eb4decb1b2597daf39f2b5d19930b1373deb693d1a61faaa640495da17
- RPC `getTransaction` confirms SUCCESS, ledger 6249876. Contract held 5 XLM (50000000 stroops) afterwards.
- Spike contract: `CCXCQXL4K6AUFLEKESGQA2BBVN5RLVHUTDSDTFGCF6NMV4GKEND2X5F4` (throwaway).
- Notes: `@stellar/stellar-sdk` 17.5 XDR objects use plain properties (`entry.rootInvocation`), not methods; `Operation.invokeContractFunction({..., auth})` accepts signed entries. Testnet protocol 30. Rust `stellar` CLI not needed: everything done through the JS SDK.

## 2. Registering a scheme next to "exact": FOUND
- Facilitator (`stellar/x402-stellar` `examples/facilitator/src/app.ts`): `new x402Facilitator().register(network, scheme)`. `register(networks, facilitator: SchemeNetworkFacilitator)` can be called repeatedly; routing in `resolveSchemeNetworkFacilitator` matches on `facilitator.scheme === requirements.scheme` and network, so `"exact"` and `"reddo"` coexist on the same network.
- A scheme class implements `SchemeNetworkFacilitator` (`scheme`, `caipFamily`, `getExtra`, `getSigners`, `verify`, `settle`), plus `SchemeNetworkClient` (`scheme`, `createPaymentPayload`) and `SchemeNetworkServer` (`scheme`, `paymentFlows`, `defaultAssetTransferMethod`, ...) from `@x402/core`.
- One 402 can offer both: `RouteConfig.accepts: PaymentOption | PaymentOption[]`, so a route can list an `exact` option and a `reddo` option.

## 3. Decision
Nested auth works on day 1 => **native Reddo scheme** (own scheme class registered next to `exact`). No relayer fallback needed so far.
