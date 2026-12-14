// Live testnet tests (use throwaway keys from ../../.env, created by scripts/deploy.mjs). Skipped when .env is absent.
import { existsSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import { Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { ReddoClientScheme, ReddoFacilitatorScheme, reddoRequirements, passphraseOf, rpcOf, readProvider, TESTNET } from "../src/index.js";

const envFile = new URL("../../../.env", import.meta.url).pathname;
const live = existsSync(envFile);
if (live) process.loadEnvFile(envFile);
const e = process.env;

describe.skipIf(!live)("ReddoFacilitatorScheme (testnet)", () => {
  let buyer: Keypair, relayer: Keypair, providerPk: string, providerKeyHex: string, facilitator: ReddoFacilitatorScheme, req: PaymentRequirements, payload: PaymentPayload;
  const cfg = () => ({ escrow: e.ESCROW_CONTRACT_ID!, rpcUrl: e.STELLAR_RPC_URL });
  const wrap = (p: Record<string, unknown>, r = req): PaymentPayload => ({ x402Version: 2, accepted: r, payload: p, resource: { url: "http://x/y" } } as unknown as PaymentPayload);

  beforeAll(async () => {
    buyer = Keypair.fromSecret(e.BUYER_SECRET!);
    relayer = Keypair.fromSecret(e.FACILITATOR_STELLAR_PRIVATE_KEY!);
    providerPk = Keypair.fromSecret(e.PROVIDER_SECRET!).publicKey();
    providerKeyHex = (await readProvider(cfg(), providerPk, providerPk)).key;
    facilitator = new ReddoFacilitatorScheme([relayer], { escrow: e.ESCROW_CONTRACT_ID!, rpcUrl: e.STELLAR_RPC_URL });
    const { sequence } = await rpcOf(cfg()).getLatestLedger();
    req = reddoRequirements({ escrow: e.ESCROW_CONTRACT_ID!, asset: e.TOKEN_CONTRACT_ID!, amount: 1_0000000n, payTo: providerPk, providerKey: providerKeyHex, deadlineLedger: sequence + 60 });
    const p = await new ReddoClientScheme(buyer).createPaymentPayload(2, req);
    payload = wrap(p.payload);
  }, 60_000);

  it("accepts a well-formed deposit", async () => {
    const v = await facilitator.verify(payload, req);
    expect(v).toMatchObject({ isValid: true, payer: buyer.publicKey() });
  }, 30_000);

  it("rejects a different amount than the one signed", async () => {
    const r2 = { ...req, amount: "20000000" };
    expect((await facilitator.verify(wrap(payload.payload, r2), r2)).isValid).toBe(false);
  });

  it("rejects a different escrow contract", async () => {
    const other = new ReddoFacilitatorScheme([relayer], { escrow: e.TOKEN_CONTRACT_ID!, rpcUrl: e.STELLAR_RPC_URL });
    expect((await other.verify(payload, req)).invalidReason).toBe("wrong_escrow_contract");
  });

  it("rejects a different payTo (provider)", async () => {
    const r2 = { ...req, payTo: buyer.publicKey() };
    expect((await facilitator.verify(wrap(payload.payload, r2), r2)).invalidReason).toBe("wrong_provider");
  });

  it("rejects a plain token transfer (exact-style payload) because it is not our deposit", async () => {
    const tx = new TransactionBuilder(await rpcOf(cfg()).getAccount(buyer.publicKey()), { fee: "100", networkPassphrase: passphraseOf({}) })
      .addOperation(Operation.invokeContractFunction({ contract: e.TOKEN_CONTRACT_ID!, function: "transfer", args: [] })).setTimeout(30).build();
    const v = await facilitator.verify(wrap({ transaction: tx.toXDR(), nonce: "1" }), req);
    expect(v).toMatchObject({ isValid: false, invalidReason: "wrong_contract" });
  });

  it("rejects an extra sub-invocation smuggled into the auth tree", async () => {
    const tx = TransactionBuilder.fromXDR((payload.payload as any).transaction, passphraseOf({})) as any;
    const op = tx.operations[0];
    op.auth[0].rootInvocation.subInvocations.push(op.auth[0].rootInvocation.subInvocations[0]);
    const evil = new TransactionBuilder(await rpcOf(cfg()).getAccount(buyer.publicKey()), { fee: "100", networkPassphrase: passphraseOf({}) })
      .addOperation(Operation.invokeHostFunction({ func: op.func, auth: op.auth })).setTimeout(30).build();
    const v = await facilitator.verify(wrap({ ...(payload.payload as object), transaction: evil.toXDR() }), req);
    expect(v).toMatchObject({ isValid: false, invalidReason: "unexpected_sub_invocations" });
  });

  it("rejects when the fee exceeds the cap", async () => {
    const cheap = new ReddoFacilitatorScheme([relayer], { escrow: e.ESCROW_CONTRACT_ID!, rpcUrl: e.STELLAR_RPC_URL, maxTransactionFeeStroops: 1 });
    expect((await cheap.verify(payload, req)).invalidReason).toBe("fee_above_cap");
  });

  it("settles on-chain and returns the escrow id", async () => {
    const s = await facilitator.settle(payload, req);
    expect(s.success).toBe(true);
    expect(s.transaction).toHaveLength(64);
    expect(Number((s.extra as any).escrowId)).toBeGreaterThan(0);
    console.log("settle tx", s.transaction, "escrow", (s.extra as any).escrowId);
  }, 60_000);
});
