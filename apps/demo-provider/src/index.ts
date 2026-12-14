// Demo provider: three paid endpoints behind reddoGate.
//   GET /good     -> serves exactly the committed response            -> released, reputation "served" +1
//   GET /garbage  -> commits a deterministic response, serves garbage  -> receipt hash mismatch -> refund + bond slash
//   GET /dead     -> hangs past the deadline, never delivers a receipt -> auto-refund after deadline
import { existsSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import express from "express";
import { reddoGate, sha256Hex } from "reddo-sdk";

const envFile = new URL("../../../.env", import.meta.url).pathname;
if (existsSync(envFile)) process.loadEnvFile(envFile);
const e = process.env;
const need = (k: string) => { const v = e[k]; if (!v) throw new Error(`missing env ${k}`); return v; };

const QUOTE = JSON.stringify({ pair: "XLM/USD", price: "0.4217", asof: "fixed-demo-value" });
const GARBAGE = "lorem ipsum dolor sit amet - this is not the quote you paid for";
const PRICE = 1_000_000n; // 0.1 XLM

const app = express();
app.use(reddoGate({
  escrow: need("ESCROW_CONTRACT_ID"), asset: need("TOKEN_CONTRACT_ID"), rpcUrl: e.STELLAR_RPC_URL,
  facilitatorUrl: e.FACILITATOR_URL ?? "http://localhost:4022",
  provider: Keypair.fromSecret(need("PROVIDER_SECRET")), receiptSecretHex: need("PROVIDER_RECEIPT_SECRET"),
  routes: {
    "GET /good": { price: PRICE, deadlineLedgers: 40, expectedResponseHash: sha256Hex(Buffer.from(QUOTE)) },
    "GET /garbage": { price: PRICE, deadlineLedgers: 40, expectedResponseHash: sha256Hex(Buffer.from(QUOTE)) },
    "GET /dead": { price: PRICE, deadlineLedgers: 12 }, // ~60 s to answer
  },
  onEvent: (ev) => console.log("[gate]", JSON.stringify(ev, (_, v) => (typeof v === "bigint" ? v.toString() : v))),
}));
app.get("/good", (_req, res) => res.type("application/json").send(QUOTE));
app.get("/garbage", (_req, res) => res.type("application/json").send(GARBAGE));
app.get("/dead", (_req, res) => setTimeout(() => res.type("application/json").send(QUOTE), 120_000)); // answers far too late
app.get("/health", (_req, res) => res.json({ ok: true }));

const port = Number(e.PORT ?? 4021);
app.listen(port, () => console.log(`demo provider on :${port}`));
