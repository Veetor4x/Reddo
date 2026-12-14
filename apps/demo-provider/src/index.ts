import { existsSync } from "node:fs";
import { createProviderApp } from "./app.js";

const envFile = new URL("../../../.env", import.meta.url).pathname;
if (existsSync(envFile)) process.loadEnvFile(envFile);
const e = process.env;
const need = (k: string) => { const v = e[k]; if (!v) throw new Error(`missing env ${k}`); return v; };
const app = createProviderApp({
  escrow: need("ESCROW_CONTRACT_ID"), asset: need("TOKEN_CONTRACT_ID"), rpcUrl: e.STELLAR_RPC_URL,
  facilitatorUrl: e.FACILITATOR_URL ?? "http://localhost:4022",
  fast: e.DEMO_FAST === "1",
  providerSecret: need("PROVIDER_SECRET"), receiptSecretHex: need("PROVIDER_RECEIPT_SECRET"),
  onEvent: (ev) => console.log("[gate]", JSON.stringify(ev, (_, v) => (typeof v === "bigint" ? v.toString() : v))),
});
const port = Number(e.PORT ?? 4021);
app.listen(port, () => console.log(`demo provider on :${port}`));
