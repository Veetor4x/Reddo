// Registers the demo provider on the escrow contract(s) (receipt key + XLM bond). Idempotent.
import "./load-env.mjs";
import { Keypair } from "@stellar/stellar-sdk";
import { registerProvider, readProvider } from "../packages/sdk/src/index.ts";
const e = process.env;
const provider = Keypair.fromSecret(e.PROVIDER_SECRET);
const key = Keypair.fromRawEd25519Seed(Buffer.from(e.PROVIDER_RECEIPT_SECRET, "hex")).rawPublicKey();
for (const escrow of [e.ESCROW_CONTRACT_ID, e.ESCROW_CONTRACT_ID_FAST].filter(Boolean)) {
  const cfg = { escrow, rpcUrl: e.STELLAR_RPC_URL };
  try { await readProvider(cfg, provider.publicKey(), provider.publicKey()); console.log("already registered on", escrow); }
  catch {
    const r = await registerProvider(cfg, provider, Buffer.from(key), e.TOKEN_CONTRACT_ID, 50_0000000n); // 50 XLM bond
    console.log("registered on", escrow, "tx", r.hash);
  }
}
