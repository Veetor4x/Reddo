// Registers the demo provider on the escrow contract (receipt key + XLM bond). Idempotent.
import "./load-env.mjs";
import { Keypair } from "@stellar/stellar-sdk";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { registerProvider, readProvider } from "../packages/sdk/src/index.ts";
const e = process.env;
const cfg = { escrow: e.ESCROW_CONTRACT_ID, rpcUrl: e.STELLAR_RPC_URL };
const provider = Keypair.fromSecret(e.PROVIDER_SECRET);
const seed = Buffer.from(e.PROVIDER_RECEIPT_SECRET, "hex");
const key = Keypair.fromRawEd25519Seed(seed).rawPublicKey();
try { console.log("already registered:", await readProvider(cfg, provider.publicKey(), provider.publicKey())); }
catch {
  const r = await registerProvider(cfg, provider, Buffer.from(key), e.TOKEN_CONTRACT_ID, 50_0000000n); // 50 XLM bond
  console.log("registered, tx", r.hash);
  console.log(await readProvider(cfg, provider.publicKey(), provider.publicKey()));
}
