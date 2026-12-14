import { Keypair } from "@stellar/stellar-sdk";
import type { NextFunction, Request, Response } from "express";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { TESTNET, deliver, rpcOf, type ChainConfig } from "./chain.js";
import { reddoRequirements } from "./requirements.js";
import { REDDO_SCHEME, type ReddoExtra } from "./scheme.js";
import { receiptMessage, sha256Hex, ZERO_HASH, type Receipt } from "./terms.js";

export interface RouteTerms {
  /** Price in the token's smallest unit. */
  price: bigint;
  /** Ledgers (~5 s each) the provider has to answer with a signed receipt. */
  deadlineLedgers?: number;
  expectedStatus?: number;
  /** sha256 hex of the exact response body the provider commits to (deterministic resources). */
  expectedResponseHash?: string;
}
export type GateEvent =
  | { type: "settled"; escrowId: bigint; tx: string; payer?: string }
  | { type: "delivered"; escrowId: bigint; tx: string; status: number; responseHash: string }
  | { type: "deliver_skipped"; escrowId: bigint; reason: string }
  | { type: "error"; message: string };

export interface GateOptions {
  escrow: string;
  asset: string;
  facilitatorUrl: string;
  /** Provider account: pays for `deliver` transactions and is `payTo`. */
  provider: Keypair;
  /** 32-byte ed25519 seed (hex) whose public key was registered on-chain as the receipt key. */
  receiptSecretHex: string;
  /** Routes keyed by "METHOD /path". */
  routes: Record<string, RouteTerms>;
  network?: string;
  rpcUrl?: string;
  onEvent?: (e: GateEvent) => void;
}


/** Express middleware: 402 with a `reddo` option, settle the deposit via the facilitator, serve, then submit the signed receipt. */
export function reddoGate(o: GateOptions) {
  const receiptKey = Keypair.fromRawEd25519Seed(Buffer.from(o.receiptSecretHex, "hex"));
  const cfg: ChainConfig = { escrow: o.escrow, rpcUrl: o.rpcUrl, network: o.network ?? TESTNET };
  const emit = (e: GateEvent) => o.onEvent?.(e);

  const requirementsFor = async (t: RouteTerms): Promise<PaymentRequirements> => {
    const { sequence } = await rpcOf(cfg).getLatestLedger();
    return reddoRequirements({
      network: cfg.network, escrow: o.escrow, asset: o.asset, amount: t.price, payTo: o.provider.publicKey(),
      providerKey: Buffer.from(receiptKey.rawPublicKey()).toString("hex"), deadlineLedger: sequence + (t.deadlineLedgers ?? 40),
      expectedStatus: t.expectedStatus ?? 200, expectedResponseHash: t.expectedResponseHash,
    });
  };
  const post = async (path: string, body: unknown) => (await fetch(o.facilitatorUrl + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;

  return async (req: Request, res: Response, next: NextFunction) => {
    const terms = o.routes[`${req.method} ${req.path}`];
    if (!terms) return next();
    const url = `${req.protocol}://${req.get("host")}${req.originalUrl}`;
    const header = req.get("PAYMENT-SIGNATURE");
    try {
      if (!header) {
        const accepts = [await requirementsFor(terms)];
        const pr = { x402Version: 2, error: "payment required", resource: { url }, accepts };
        res.status(402).set("PAYMENT-REQUIRED", encodePaymentRequiredHeader(pr as never)).json(pr);
        return;
      }
      const payload = decodePaymentSignatureHeader(header) as PaymentPayload;
      const accepted = payload.accepted;
      const extra = accepted?.extra as unknown as ReddoExtra | undefined;
      const { sequence } = await rpcOf(cfg).getLatestLedger();
      // The buyer may only pay on terms this route actually offers.
      const ok = accepted?.scheme === REDDO_SCHEME && accepted.payTo === o.provider.publicKey() && accepted.asset === o.asset && BigInt(accepted.amount) === terms.price
        && extra?.escrow === o.escrow && extra.terms.expectedStatus === (terms.expectedStatus ?? 200)
        && extra.terms.expectedResponseHash === (terms.expectedResponseHash ?? ZERO_HASH)
        && extra.terms.deadlineLedger > sequence && extra.terms.deadlineLedger <= sequence + (terms.deadlineLedgers ?? 40) + 5;
      if (!ok) { res.status(402).json({ error: "payment does not match this route's terms" }); return; }

      const s = await post("/settle", { paymentPayload: payload, paymentRequirements: accepted });
      if (!s.success) { res.status(402).json({ error: "payment failed", reason: s.errorReason, message: s.errorMessage }); return; }
      const escrowId = BigInt(s.extra.escrowId);
      emit({ type: "settled", escrowId, tx: s.transaction, payer: s.payer });
      res.set("PAYMENT-RESPONSE", encodePaymentResponseHeader(s)).set("X-REDDO-ESCROW", escrowId.toString());

      // Capture exactly what we send so the receipt hash is of the real response body.
      const chunks: Buffer[] = [];
      const write = res.write.bind(res), end = res.end.bind(res);
      const grab = (c: unknown, enc?: unknown) => { if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string, typeof enc === "string" ? (enc as BufferEncoding) : "utf8")); };
      (res as any).write = (c: unknown, enc?: unknown, cb?: unknown) => { grab(c, enc); return (write as any)(c, enc, cb); };
      (res as any).end = (c?: unknown, enc?: unknown, cb?: unknown) => { grab(c, enc); return (end as any)(c, enc, cb); };
      res.on("finish", () => {
        const receipt: Receipt = { termsHash: extra!.termsHash, responseHash: sha256Hex(Buffer.concat(chunks)), status: res.statusCode, timestamp: Math.floor(Date.now() / 1000) };
        void submitReceipt(escrowId, receipt, extra!.terms.deadlineLedger);
      });
      next();
    } catch (e) {
      emit({ type: "error", message: (e as Error).message });
      if (!res.headersSent) res.status(500).json({ error: "gate_error" });
    }
  };

  async function submitReceipt(escrowId: bigint, receipt: Receipt, deadlineLedger: number) {
    try {
      const { sequence } = await rpcOf(cfg).getLatestLedger();
      if (sequence > deadlineLedger) return emit({ type: "deliver_skipped", escrowId, reason: "deadline passed" });
      const sig = Buffer.from(receiptKey.sign(receiptMessage(escrowId, receipt)));
      const r = await deliver(cfg, o.provider, escrowId, receipt, sig);
      emit({ type: "delivered", escrowId, tx: r.hash, status: receipt.status, responseHash: receipt.responseHash });
    } catch (e) {
      emit({ type: "error", message: `deliver failed: ${(e as Error).message}` });
    }
  }
}
