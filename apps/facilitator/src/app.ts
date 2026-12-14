import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { Keypair } from "@stellar/stellar-sdk";
import { ReddoFacilitatorScheme } from "reddo-sdk";
import express from "express";

export interface FacilitatorConfig { secret: string; escrow: string; rpcUrl?: string; network?: string }

/** x402 facilitator exposing the official "exact" scheme and our native "reddo" scheme side by side. */
export function createFacilitatorApp(c: FacilitatorConfig) {
  const network = (c.network ?? "stellar:testnet") as `${string}:${string}`;
  const rpcUrl = c.rpcUrl ?? "https://soroban-testnet.stellar.org";
  const facilitator = new x402Facilitator()
    .register(network, new ExactStellarScheme([createEd25519Signer(c.secret)], { rpcConfig: { url: rpcUrl } }))
    .register(network, new ReddoFacilitatorScheme([Keypair.fromSecret(c.secret)], { escrow: c.escrow, rpcUrl }) as never);

  const app = express();
  app.use(express.json({ limit: "256kb" }));
  app.get("/supported", (_req, res) => res.json(facilitator.getSupported()));
  app.post("/verify", async (req, res) => {
    try { res.json(await facilitator.verify(req.body.paymentPayload, req.body.paymentRequirements)); }
    catch (e) { res.status(400).json({ isValid: false, invalidReason: "verify_error", invalidMessage: (e as Error).message }); }
  });
  app.post("/settle", async (req, res) => {
    try { res.json(await facilitator.settle(req.body.paymentPayload, req.body.paymentRequirements)); }
    catch (e) { res.status(400).json({ success: false, errorReason: "settle_error", errorMessage: (e as Error).message, transaction: "", network }); }
  });
  return app;
}
