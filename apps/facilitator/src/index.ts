// Reddo facilitator: x402 facilitator with the official "exact" scheme AND our native "reddo" scheme side by side.
import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { Keypair } from "@stellar/stellar-sdk";
import { ReddoFacilitatorScheme } from "reddo-sdk";
import express from "express";

const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`missing env ${k}`); return v; };
const network = process.env.STELLAR_NETWORK ?? "stellar:testnet";
const rpcUrl = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const secret = need("FACILITATOR_STELLAR_PRIVATE_KEY");

const facilitator = new x402Facilitator()
  .register(network as `${string}:${string}`, new ExactStellarScheme([createEd25519Signer(secret)], { rpcConfig: { url: rpcUrl } }))
  .register(network as `${string}:${string}`, new ReddoFacilitatorScheme([Keypair.fromSecret(secret)], { escrow: need("ESCROW_CONTRACT_ID"), rpcUrl }) as never);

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
const port = Number(process.env.FACILITATOR_PORT ?? 4022);
app.listen(port, () => console.log(`reddo facilitator on :${port} (schemes: exact, reddo; network ${network})`));
