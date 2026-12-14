import { createHash } from "node:crypto";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

/** Terms committed on-chain at deposit time (mirror of `Terms` in contracts/reddo-escrow). */
export interface Terms {
  deadlineLedger: number;
  expectedStatus: number;
  /** 32-byte hex; all zeros = no response hash committed. */
  expectedResponseHash: string;
}

/** Provider-signed receipt (mirror of `Receipt` in the contract). */
export interface Receipt {
  termsHash: string; // hex
  responseHash: string; // hex
  status: number;
  timestamp: number; // unix seconds
}

export const ZERO_HASH = "00".repeat(32);
const TERMS_TAG = Buffer.from("REDDO-TERMS-1");
const RECEIPT_TAG = Buffer.from("REDDO-RECEIPT-1");

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(n); return b; };
const i128 = (n: bigint) => { const b = Buffer.alloc(16); b.writeBigInt64BE(n >> 64n, 0); b.writeBigUInt64BE(n & 0xffffffffffffffffn, 8); return b; };
const hex32 = (h: string) => { const b = Buffer.from(h, "hex"); if (b.length !== 32) throw new Error("expected 32-byte hex"); return b; };

export const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** sha256("REDDO-TERMS-1" || amount(i128 BE) || deadline(u32) || status(u32) || responseHash(32)). Matches the contract. */
export function termsHash(amount: bigint, t: Terms): string {
  return sha256Hex(Buffer.concat([TERMS_TAG, i128(amount), u32(t.deadlineLedger), u32(t.expectedStatus), hex32(t.expectedResponseHash)]));
}

/** "REDDO-RECEIPT-1" || escrowId(u64) || termsHash || responseHash || status(u32) || timestamp(u64). Matches the contract. */
export function receiptMessage(escrowId: bigint, r: Receipt): Buffer {
  return Buffer.concat([RECEIPT_TAG, u64(escrowId), hex32(r.termsHash), hex32(r.responseHash), u32(r.status), u64(BigInt(r.timestamp))]);
}

const bytesN = (h: string) => nativeToScVal(hex32(h), { type: "bytes" });

export const termsToScVal = (t: Terms): xdr.ScVal =>
  nativeToScVal(
    { deadline_ledger: t.deadlineLedger, expected_response_hash: hex32(t.expectedResponseHash), expected_status: t.expectedStatus },
    { type: { deadline_ledger: ["symbol", "u32"], expected_response_hash: ["symbol", "bytes"], expected_status: ["symbol", "u32"] } },
  );

export const receiptToScVal = (r: Receipt): xdr.ScVal =>
  nativeToScVal(
    { response_hash: hex32(r.responseHash), status: r.status, terms_hash: hex32(r.termsHash), timestamp: BigInt(r.timestamp) },
    { type: { response_hash: ["symbol", "bytes"], status: ["symbol", "u32"], terms_hash: ["symbol", "bytes"], timestamp: ["symbol", "u64"] } },
  );

export const addr = (a: string) => nativeToScVal(Address.fromString(a), { type: "address" });
export const bytesScVal = bytesN;
