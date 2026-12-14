// THROWAWAY SPIKE (14 Dec 2026): one buyer-signed auth entry authorizes deposit() + nested token transfer.
// Relayer (separate account) pays fees and submits. New throwaway testnet keys; no code from the 11 Dec spike.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  Keypair, rpc, TransactionBuilder, Networks, Operation, Contract, Address, Asset, BASE_FEE,
  authorizeEntry, nativeToScVal, scValToNative, xdr,
} from "@stellar/stellar-sdk";

const RPC = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASS = Networks.TESTNET;
const server = new rpc.Server(RPC);
const KEYFILE = new URL("../.spike-keys.json", import.meta.url).pathname; // git-ignored
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let keys;
if (existsSync(KEYFILE)) keys = JSON.parse(readFileSync(KEYFILE, "utf8"));
else {
  keys = { buyer: Keypair.random().secret(), relayer: Keypair.random().secret() };
  writeFileSync(KEYFILE, JSON.stringify(keys));
}
const buyer = Keypair.fromSecret(keys.buyer);
const relayer = Keypair.fromSecret(keys.relayer);
console.log("buyer  ", buyer.publicKey());
console.log("relayer", relayer.publicKey());

async function fund(pk) {
  try { await server.getAccount(pk); return; } catch {}
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pk}`);
  if (!r.ok) throw new Error("friendbot " + r.status + " " + (await r.text()).slice(0, 200));
  await sleep(2000);
}
await fund(buyer.publicKey());
await fund(relayer.publicKey());

async function submit(tx) {
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error("send error " + JSON.stringify(sent.errorResult?.toXDR?.("base64")));
  for (let i = 0; i < 40; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status !== "NOT_FOUND") return { hash: sent.hash, r };
    await sleep(1500);
  }
  throw new Error("timeout " + sent.hash);
}

// 1) upload wasm + create contract (relayer)
const wasm = readFileSync(new URL("../target/wasm32v1-none/release/spike_deposit.wasm", import.meta.url));
async function relayerTx(op) {
  const acct = await server.getAccount(relayer.publicKey());
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: PASS }).addOperation(op).setTimeout(120).build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(relayer);
  return submit(prepared);
}
const up = await relayerTx(Operation.uploadContractWasm({ wasm }));
if (up.r.status !== "SUCCESS") throw new Error("upload failed");
const wasmHash = up.r.returnValue ? Buffer.from(scValToNative(up.r.returnValue)) : null;
const cr = await relayerTx(Operation.createCustomContract({ address: Address.fromString(relayer.publicKey()), wasmHash, salt: Keypair.random().rawPublicKey() }));
if (cr.r.status !== "SUCCESS") throw new Error("create failed");
const contractId = Address.fromScVal(cr.r.returnValue).toString();
console.log("spike contract", contractId);

// 2) deposit with ONE buyer-signed auth entry; tx source = relayer
const token = Asset.native().contractId(PASS); // native XLM SAC
const amount = 5_0000000n; // 5 XLM
const op = new Contract(contractId).call(
  "deposit",
  nativeToScVal(Address.fromString(buyer.publicKey())),
  nativeToScVal(Address.fromString(token)),
  nativeToScVal(amount, { type: "i128" }),
);
const acct = await server.getAccount(relayer.publicKey());
let tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: PASS }).addOperation(op).setTimeout(120).build();
const sim = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) throw new Error("sim: " + sim.error);
const auth = sim.result.auth;
console.log("auth entries from simulation:", auth.length);
const fnName = (inv) => { const f = inv.function; const c = f.invokeContract ?? f.value ?? f; return Buffer.from(c.functionName ?? c.function_name ?? "?").toString(); };
const printTree = (inv, d = 0) => {
  console.log(" ".repeat(d * 2) + "-", fnName(inv));
  (inv.subInvocations ?? []).forEach((s) => printTree(s, d + 1));
};
auth.forEach((e) => printTree(e.rootInvocation));
const { sequence } = await server.getLatestLedger();
const signedAuth = [];
for (const e of auth) signedAuth.push(await authorizeEntry(e, buyer, sequence + 100, PASS)); // buyer signs ONE entry
// re-simulate with the signed auth (enforcing mode), then assemble and let relayer sign
const op2 = Operation.invokeContractFunction({
  contract: contractId, function: "deposit",
  args: [nativeToScVal(Address.fromString(buyer.publicKey())), nativeToScVal(Address.fromString(token)), nativeToScVal(amount, { type: "i128" })],
  auth: signedAuth,
});
const acct2 = await server.getAccount(relayer.publicKey());
const tx2 = new TransactionBuilder(acct2, { fee: BASE_FEE, networkPassphrase: PASS }).addOperation(op2).setTimeout(120).build();
const assembled = await server.prepareTransaction(tx2);
assembled.sign(relayer);
const dep = await submit(assembled);
console.log("DEPOSIT status:", dep.r.status);
console.log("TX HASH:", dep.hash, "len", dep.hash.length);
console.log("https://stellar.expert/explorer/testnet/tx/" + dep.hash);
if (dep.r.status === "SUCCESS") console.log("contract balance after (stroops):", scValToNative(dep.r.returnValue).toString());
else console.log(JSON.stringify(dep.r.resultXdr?.toXDR?.("base64")));
