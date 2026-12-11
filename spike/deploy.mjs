import * as S from "@stellar/stellar-sdk";
import fs from "node:fs";
const { Keypair, rpc, TransactionBuilder, Networks, Operation, Address, xdr } = S;
const PASS = Networks.TESTNET, server = new rpc.Server("https://soroban-testnet.stellar.org");
export async function send(kp, op) {
  const acc = await server.getAccount(kp.publicKey());
  let tx = new TransactionBuilder(acc, { fee: "1000000", networkPassphrase: PASS }).addOperation(op).setTimeout(60).build();
  tx = await server.prepareTransaction(tx); tx.sign(kp);
  const s = await server.sendTransaction(tx); if (s.status === "ERROR") throw new Error(JSON.stringify(s));
  let r; do { await new Promise(x => setTimeout(x, 1500)); r = await server.getTransaction(s.hash); } while (r.status === "NOT_FOUND");
  if (r.status !== "SUCCESS") throw new Error("tx failed " + s.hash);
  return r;
}
export async function deploy(kp, wasmPath) {
  const wasm = fs.readFileSync(wasmPath);
  await send(kp, Operation.uploadContractWasm({ wasm }));
  const hash = S.hash(wasm);
  const r = await send(kp, Operation.createCustomContract({ address: new Address(kp.publicKey()), wasmHash: hash, salt: Keypair.random().rawPublicKey() }));
  return Address.fromScVal(r.returnValue).toString();
}
if (process.argv[1].endsWith("deploy.mjs")) {
  const kp = Keypair.random();
  const f = await fetch("https://friendbot.stellar.org/?addr=" + kp.publicKey()); console.log("friendbot", f.status);
  console.log("SPIKE_ID", await deploy(kp, process.argv[2]));
}
