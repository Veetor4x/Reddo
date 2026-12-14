import { existsSync } from "node:fs";
import { createFacilitatorApp } from "./app.js";

const envFile = new URL("../../../.env", import.meta.url).pathname;
if (existsSync(envFile)) process.loadEnvFile(envFile);
const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`missing env ${k}`); return v; };
const app = createFacilitatorApp({ secret: need("FACILITATOR_STELLAR_PRIVATE_KEY"), escrow: need("ESCROW_CONTRACT_ID"), rpcUrl: process.env.STELLAR_RPC_URL, network: process.env.STELLAR_NETWORK });
const port = Number(process.env.FACILITATOR_PORT ?? 4022);
app.listen(port, () => console.log(`reddo facilitator on :${port} (schemes: exact, reddo)`));
