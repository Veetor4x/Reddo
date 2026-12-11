import * as S from "@stellar/stellar-sdk";
const { Keypair, rpc, Contract, TransactionBuilder, Networks, nativeToScVal, Address, authorizeEntry, Asset } = S;
const RPC = "https://soroban-testnet.stellar.org", PASS = Networks.TESTNET;
const server = new rpc.Server(RPC);
const [spikeId] = process.argv.slice(2);
const fund = async (kp) => { const r = await fetch("https://friendbot.stellar.org/?addr=" + kp.publicKey()); console.log("friendbot", kp.publicKey().slice(0,6), r.status); };
const buyer = Keypair.random(), relayer = Keypair.random();   // throwaway testnet keys
await fund(buyer); await fund(relayer);
const token = Asset.native().contractId(PASS);
const src = await server.getAccount(relayer.publicKey());      // relayer is tx source / fee payer
const op = new Contract(spikeId).call("deposit", new Address(buyer.publicKey()).toScVal(), new Address(token).toScVal(), nativeToScVal(10_000_000n, { type: "i128" }));
let tx = new TransactionBuilder(src, { fee: "1000000", networkPassphrase: PASS }).addOperation(op).setTimeout(60).build();
const sim = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) throw new Error("sim: " + sim.error);
const entries = sim.result.auth.map(e => typeof e === "string" ? S.xdr.SorobanAuthorizationEntry.fromXDR(e, "base64") : e);
console.log("auth entries from sim:", entries.length, "creds:", entries.map(e => e.credentials.type));
const latest = (await server.getLatestLedger()).sequence;
const signed = [];
for (const e of entries) signed.push(await authorizeEntry(e, buyer, latest + 100, PASS)); // ONE buyer signature
tx = new TransactionBuilder(await server.getAccount(relayer.publicKey()), { fee: "1000000", networkPassphrase: PASS }).addOperation(S.Operation.invokeContractFunction({ contract: spikeId, function: "deposit", args: [new Address(buyer.publicKey()).toScVal(), new Address(token).toScVal(), nativeToScVal(10_000_000n, { type: "i128" })], auth: signed })).setTimeout(60).build();
const sim2 = await server.simulateTransaction(tx);           // re-sim in enforcing mode w/ signed auth to get footprint+resources
if (rpc.Api.isSimulationError(sim2)) throw new Error("sim2: " + sim2.error);
const prepared = rpc.assembleTransaction(tx, sim2).build();
prepared.sign(relayer);
const sent = await server.sendTransaction(prepared);
console.log("send", sent.status, sent.hash, JSON.stringify(sent.errorResult ?? sent, (k,v)=>typeof v==="bigint"?v.toString():v).slice(0,600));
let r; for (let i=0;i<30;i++){ r = await server.getTransaction(sent.hash); if (r.status !== "NOT_FOUND") break; await new Promise(x=>setTimeout(x,1000)); }
console.log("RESULT", r.status, "https://stellar.expert/explorer/testnet/tx/" + sent.hash);
