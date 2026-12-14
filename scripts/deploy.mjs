// Deploys reddo-escrow to Stellar testnet via the JS SDK. Generates throwaway keys into .env (git-ignored).
// Usage: cargo build -p reddo-escrow --target wasm32v1-none --release && node scripts/deploy.mjs
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Keypair, rpc, TransactionBuilder, Networks, Operation, Address, Asset, BASE_FEE, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

const ENV = new URL("../.env", import.meta.url).pathname;
const load = () => Object.fromEntries(existsSync(ENV) ? readFileSync(ENV, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]) : []);
const env = load();
const set = (k, v) => { env[k] = v; writeFileSync(ENV, Object.entries(env).map(([a, b]) => `${a}=${b}`).join("\n") + "\n"); };
env.STELLAR_NETWORK ??= "stellar:testnet"; env.STELLAR_RPC_URL ??= "https://soroban-testnet.stellar.org"; env.PORT ??= "4021";
env.FACILITATOR_STELLAR_PRIVATE_KEY ??= Keypair.random().secret();
env.BUYER_SECRET ??= Keypair.random().secret();
env.PROVIDER_SECRET ??= Keypair.random().secret();
env.PROVIDER_RECEIPT_SECRET ??= randomBytes(32).toString("hex"); // ed25519 seed (hex)
set("STELLAR_NETWORK", env.STELLAR_NETWORK);

const PASS = Networks.TESTNET;
const server = new rpc.Server(env.STELLAR_RPC_URL);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deployer = Keypair.fromSecret(env.FACILITATOR_STELLAR_PRIVATE_KEY);
for (const s of [env.FACILITATOR_STELLAR_PRIVATE_KEY, env.BUYER_SECRET, env.PROVIDER_SECRET]) {
  const pk = Keypair.fromSecret(s).publicKey();
  try { await server.getAccount(pk); } catch {
    const r = await fetch(`https://friendbot.stellar.org/?addr=${pk}`); if (!r.ok) throw new Error("friendbot " + r.status); await sleep(2500);
  }
}
async function send(op) {
  const tx = new TransactionBuilder(await server.getAccount(deployer.publicKey()), { fee: BASE_FEE, networkPassphrase: PASS }).addOperation(op).setTimeout(120).build();
  const p = await server.prepareTransaction(tx); p.sign(deployer);
  const s = await server.sendTransaction(p);
  for (let i = 0; i < 40; i++) { const r = await server.getTransaction(s.hash); if (r.status !== "NOT_FOUND") { if (r.status !== "SUCCESS") throw new Error("tx failed " + s.hash); return { hash: s.hash, r }; } await sleep(1500); }
  throw new Error("timeout " + s.hash);
}
const wasm = readFileSync(new URL("../target/wasm32v1-none/release/reddo_escrow.wasm", import.meta.url));
const up = await send(Operation.uploadContractWasm({ wasm }));
const wasmHash = Buffer.from(scValToNative(up.r.returnValue));
const CONTEST_WINDOW = Number(process.env.CONTEST_WINDOW ?? 6); // ledgers (~30 s); short for the demo, configurable
const FAST_WINDOW = 1; // DEMO_FAST instance: contest window of 1 ledger (~5 s)
set("TOKEN_CONTRACT_ID", Asset.native().contractId(PASS)); // native XLM SAC for the demo
let rows = "";
for (const [name, window] of [["ESCROW_CONTRACT_ID", CONTEST_WINDOW], ["ESCROW_CONTRACT_ID_FAST", FAST_WINDOW]]) {
  if (env[name] && !process.env.REDEPLOY) { console.log(`${name} already deployed (${env[name]}); set REDEPLOY=1 to deploy a new one`); continue; }
  const cr = await send(Operation.createCustomContract({
    address: Address.fromString(deployer.publicKey()), wasmHash, salt: randomBytes(32),
    constructorArgs: [nativeToScVal(window, { type: "u32" })],
  }));
  const id = Address.fromScVal(cr.r.returnValue).toString();
  set(name, id);
  rows += `\n## Deploy ${new Date().toISOString()} (${name === "ESCROW_CONTRACT_ID" ? "normal" : "DEMO_FAST"})\n- escrow contract: \`${id}\` (contest window ${window} ledgers)\n- token (native XLM SAC): \`${env.TOKEN_CONTRACT_ID}\`\n- wasm upload tx: \`${up.hash}\`\n- create tx: \`${cr.hash}\`\n- https://stellar.expert/explorer/testnet/contract/${id}\n`;
}
appendFileSync(new URL("../docs/DEPLOYMENTS.md", import.meta.url).pathname, rows);
console.log(rows);
