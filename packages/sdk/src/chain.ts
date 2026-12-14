import {
  Address, BASE_FEE, Contract, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { addr, bytesScVal, receiptToScVal, termsToScVal, ZERO_HASH, type Receipt, type Terms } from "./terms.js";

export const TESTNET = "stellar:testnet";
export const PASSPHRASE: Record<string, string> = { [TESTNET]: Networks.TESTNET };
export const DEFAULT_RPC = "https://soroban-testnet.stellar.org";
export const LEDGER_SECONDS = 5;
export const explorerTx = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

export interface ChainConfig { rpcUrl?: string; network?: string; escrow: string }
export const rpcOf = (c: { rpcUrl?: string }) => new rpc.Server(c.rpcUrl ?? DEFAULT_RPC);
export const passphraseOf = (c: { network?: string }) => PASSPHRASE[c.network ?? TESTNET] ?? Networks.TESTNET;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Provider { key: string; bond: bigint; served: number; refunded: number; violations: number }
export type EscrowState = "Open" | "Delivered" | "Released" | "Refunded" | "Violated";
export interface EscrowView {
  buyer: string; provider: string; token: string; amount: bigint; state: EscrowState; termsHash: string;
  terms: Terms; deliveredLedger: number;
}

/** Simulate a read-only contract call and return the native result. */
async function readCall(c: ChainConfig, source: string, method: string, args: xdr.ScVal[]) {
  const server = rpcOf(c);
  const tx = new TransactionBuilder(await server.getAccount(source), { fee: BASE_FEE, networkPassphrase: passphraseOf(c) })
    .addOperation(new Contract(c.escrow).call(method, ...args)).setTimeout(60).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}

/** On-chain reputation counters for a provider (the source of truth). */
export async function readProvider(c: ChainConfig, source: string, provider: string): Promise<Provider> {
  const p = await readCall(c, source, "get_provider", [addr(provider)]);
  return { key: Buffer.from(p.key).toString("hex"), bond: BigInt(p.bond), served: p.served, refunded: p.refunded, violations: p.violations };
}

export async function readEscrow(c: ChainConfig, source: string, id: bigint): Promise<EscrowView> {
  const e = await readCall(c, source, "get_escrow", [nativeToScVal(id, { type: "u64" })]);
  const state = (Array.isArray(e.state) ? e.state[0] : e.state) as EscrowState;
  return {
    buyer: e.buyer, provider: e.provider, token: e.token, amount: BigInt(e.amount), state, termsHash: Buffer.from(e.terms_hash).toString("hex"),
    terms: { deadlineLedger: e.terms.deadline_ledger, expectedStatus: e.terms.expected_status, expectedResponseHash: Buffer.from(e.terms.expected_response_hash).toString("hex") },
    deliveredLedger: e.delivered_ledger,
  };
}

/** Escrow id created by `buyer` with `nonce`, if any (recovers an escrow even when the HTTP response never arrived). */
export async function escrowOf(c: ChainConfig, buyer: string, nonce: bigint): Promise<bigint | undefined> {
  const r = await readCall(c, buyer, "escrow_of", [addr(buyer), nativeToScVal(nonce, { type: "u64" })]);
  return r === undefined || r === null ? undefined : BigInt(r);
}
export async function readReceipt(c: ChainConfig, source: string, escrowId: bigint): Promise<Receipt | undefined> {
  const r = await readCall(c, source, "get_receipt", [nativeToScVal(escrowId, { type: "u64" })]);
  if (!r) return undefined;
  return { termsHash: Buffer.from(r.terms_hash).toString("hex"), responseHash: Buffer.from(r.response_hash).toString("hex"), status: r.status, timestamp: Number(r.timestamp) };
}
export async function contestWindow(c: ChainConfig, source: string): Promise<number> { return Number(await readCall(c, source, "contest_window", [])); }
export async function currentLedger(c: ChainConfig): Promise<number> { return (await rpcOf(c).getLatestLedger()).sequence; }

export async function pollTx(server: rpc.Server, hash: string, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const r = await server.getTransaction(hash);
    if (r.status !== "NOT_FOUND") return r;
    await sleep(1500);
  }
  throw new Error(`timeout waiting for ${hash}`);
}

/** Sign (source account), submit and confirm an already prepared transaction. */
export async function sendPrepared(c: ChainConfig, tx: Transaction, signer: Keypair) {
  const server = rpcOf(c);
  tx.sign(signer);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== "PENDING") throw new Error(`send failed: ${sent.status}`);
  const r = await pollTx(server, sent.hash);
  if (r.status !== "SUCCESS") throw new Error(`tx ${sent.hash} failed on-chain`);
  return { hash: sent.hash, returnValue: r.returnValue ? scValToNative(r.returnValue) : undefined };
}

/** Invoke an escrow method; `signer` pays the fee and signs (and is also the auth address when it must be). */
export async function invoke(c: ChainConfig, signer: Keypair, method: string, args: xdr.ScVal[]) {
  const server = rpcOf(c);
  const tx = new TransactionBuilder(await server.getAccount(signer.publicKey()), { fee: BASE_FEE, networkPassphrase: passphraseOf(c) })
    .addOperation(new Contract(c.escrow).call(method, ...args)).setTimeout(60).build();
  return sendPrepared(c, await server.prepareTransaction(tx), signer);
}

const id = (n: bigint) => nativeToScVal(n, { type: "u64" });
export const deliver = (c: ChainConfig, relayer: Keypair, escrowId: bigint, r: Receipt, sig: Buffer) =>
  invoke(c, relayer, "deliver", [id(escrowId), receiptToScVal(r), nativeToScVal(sig, { type: "bytes" })]);
export const release = (c: ChainConfig, relayer: Keypair, escrowId: bigint) => invoke(c, relayer, "release", [id(escrowId)]);
export const refund = (c: ChainConfig, relayer: Keypair, escrowId: bigint) => invoke(c, relayer, "refund", [id(escrowId)]);
export const claimViolation = (c: ChainConfig, relayer: Keypair, escrowId: bigint) => invoke(c, relayer, "claim_violation", [id(escrowId)]);
export const registerProvider = (c: ChainConfig, provider: Keypair, key: Buffer, token: string, bond: bigint) =>
  invoke(c, provider, "register_provider", [addr(provider.publicKey()), bytesScVal(key.toString("hex")), addr(token), nativeToScVal(bond, { type: "i128" })]);

/** Arguments of escrow.deposit, in contract order. */
export function depositArgs(a: { buyer: string; provider: string; token: string; amount: bigint; termsHash: string; nonce: bigint; terms: Terms }) {
  return [
    addr(a.buyer), addr(a.provider), addr(a.token), nativeToScVal(a.amount, { type: "i128" }),
    bytesScVal(a.termsHash), nativeToScVal(a.nonce, { type: "u64" }), termsToScVal(a.terms),
  ];
}
export const depositOp = (escrow: string, args: xdr.ScVal[], auth?: xdr.SorobanAuthorizationEntry[]) =>
  Operation.invokeContractFunction({ contract: escrow, function: "deposit", args, ...(auth ? { auth } : {}) });
export { Address };

/** Same objective test the contract applies: 2xx, expected status, and committed response hash (if any). */
export function receiptConforms(t: Terms, r: Receipt): boolean {
  return r.status >= 200 && r.status < 300 && r.status === t.expectedStatus && (t.expectedResponseHash === ZERO_HASH || t.expectedResponseHash === r.responseHash);
}

export type Outcome = { outcome: "released" | "refunded" | "violation"; tx: string; slashed?: bigint };

/** Drive an escrow to its final state: refund after a missed deadline, claim a violation, or release a conforming delivery. */
export async function settleEscrow(c: ChainConfig, keeper: Keypair, escrowId: bigint, pollMs = 3000): Promise<Outcome> {
  const window = await contestWindow(c, keeper.publicKey());
  for (;;) {
    const e = await readEscrow(c, keeper.publicKey(), escrowId);
    const ledger = await currentLedger(c);
    if (e.state === "Open" && ledger > e.terms.deadlineLedger) return { outcome: "refunded", tx: (await refund(c, keeper, escrowId)).hash };
    if (e.state === "Delivered") {
      const r = (await readReceipt(c, keeper.publicKey(), escrowId))!;
      if (!receiptConforms(e.terms, r)) {
        const v = await claimViolation(c, keeper, escrowId);
        return { outcome: "violation", tx: v.hash, slashed: BigInt(v.returnValue as bigint) };
      }
      if (ledger >= e.deliveredLedger + window) return { outcome: "released", tx: (await release(c, keeper, escrowId)).hash };
    }
    if (e.state === "Released" || e.state === "Refunded" || e.state === "Violated") return { outcome: e.state === "Released" ? "released" : e.state === "Refunded" ? "refunded" : "violation", tx: "" };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
