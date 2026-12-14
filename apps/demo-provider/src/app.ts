import { Keypair } from "@stellar/stellar-sdk";
import express from "express";
import { reddoGate, sha256Hex, type GateEvent } from "reddo-sdk";

/** The fixed quote the provider commits to (deterministic resource). */
export const QUOTE = JSON.stringify({ pair: "XLM/USD", price: "0.4217", asof: "fixed-demo-value" });
export const GARBAGE = "lorem ipsum dolor sit amet - this is not the quote you paid for";
export const PRICE = 1_000_000n; // 0.1 XLM

export interface ProviderConfig {
  escrow: string; asset: string; facilitatorUrl: string; providerSecret: string; receiptSecretHex: string; rpcUrl?: string;
  /** DEMO_FAST: shorter deadlines so a full run takes about a minute. */
  fast?: boolean;
  onEvent?: (e: GateEvent) => void;
}

/**
 * Demo provider with three paid endpoints behind reddoGate:
 *   GET /good     serves exactly the committed response            -> released
 *   GET /garbage  commits a deterministic response, serves garbage -> receipt hash mismatch -> refund + bond slash
 *   GET /dead     answers far past the deadline, no receipt        -> auto-refund after deadline
 */
export function createProviderApp(c: ProviderConfig) {
  const app = express();
  const committed = sha256Hex(Buffer.from(QUOTE));
  app.use(reddoGate({
    escrow: c.escrow, asset: c.asset, rpcUrl: c.rpcUrl, facilitatorUrl: c.facilitatorUrl,
    provider: Keypair.fromSecret(c.providerSecret), receiptSecretHex: c.receiptSecretHex, onEvent: c.onEvent,
    routes: {
      "GET /good": { price: PRICE, deadlineLedgers: c.fast ? 20 : 40, expectedResponseHash: committed },
      "GET /garbage": { price: PRICE, deadlineLedgers: c.fast ? 20 : 40, expectedResponseHash: committed },
      "GET /dead": { price: PRICE, deadlineLedgers: c.fast ? 7 : 12 }, // ~35 s (fast) / ~60 s to answer
    },
  }));
  app.get("/good", (_req, res) => res.type("application/json").send(QUOTE));
  app.get("/garbage", (_req, res) => res.type("application/json").send(GARBAGE));
  app.get("/dead", (_req, res) => setTimeout(() => res.type("application/json").send(QUOTE), 120_000)); // far too late
  app.get("/health", (_req, res) => res.json({ ok: true }));
  return app;
}
