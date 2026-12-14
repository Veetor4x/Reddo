import { Keypair } from "@stellar/stellar-sdk";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { escrowOf, readProvider, settleEscrow, type ChainConfig, type Outcome, type Provider } from "./chain.js";
import { REDDO_SCHEME, ReddoClientScheme, type ReddoExtra, type ReddoPayload } from "./scheme.js";

export interface FetchOptions {
  buyer: Keypair;
  escrow: string;
  rpcUrl?: string;
  network?: string;
  /** Refuse providers whose (refunded + violations) / total interactions exceeds this. Default 0.5. */
  maxFailureRate?: number;
  /** Abort the paid request after this many ms (the escrow is then refunded after its deadline). Default 20000. */
  timeoutMs?: number;
  /** Await the escrow's final state (release / refund / violation claim) before returning. Default true. */
  awaitFinality?: boolean;
  onEvent?: (e: FetchEvent) => void;
}
export type FetchEvent =
  | { type: "reputation"; provider: string; stats: Provider }
  | { type: "paid"; escrowId: bigint; tx?: string }
  | { type: "response"; status: number }
  | { type: "timeout" }
  | { type: "final"; outcome: Outcome };

export class ReddoRefusedError extends Error {}

export interface ReddoFetchResult {
  response?: Response;
  body?: Buffer;
  escrowId?: bigint;
  depositTx?: string;
  outcome?: Outcome;
  reputationBefore?: Provider;
}

/** fetch() for agents: reads the provider's on-chain reputation, pays into escrow, and auto-claims refunds. */
export function reddoFetch(o: FetchOptions) {
  const cfg: ChainConfig = { escrow: o.escrow, rpcUrl: o.rpcUrl, network: o.network };
  const client = new ReddoClientScheme(o.buyer, { rpcUrl: o.rpcUrl, network: o.network });
  const emit = (e: FetchEvent) => o.onEvent?.(e);

  return async (url: string, init: RequestInit = {}): Promise<ReddoFetchResult> => {
    const first = await fetch(url, init);
    if (first.status !== 402) return { response: first, body: Buffer.from(await first.arrayBuffer()) };

    const header = first.headers.get("PAYMENT-REQUIRED");
    const pr: PaymentRequired = header ? decodePaymentRequiredHeader(header) : await first.json();
    const req = pr.accepts.find((a) => a.scheme === REDDO_SCHEME);
    if (!req) throw new ReddoRefusedError("provider does not offer the reddo scheme");
    const extra = req.extra as unknown as ReddoExtra;
    if (extra.escrow !== o.escrow) throw new ReddoRefusedError("provider uses a different escrow contract");

    // Reputation gate: on-chain counters are the source of truth; the provider's claimed receipt key must match the chain.
    let reputationBefore: Provider;
    try { reputationBefore = await readProvider(cfg, o.buyer.publicKey(), req.payTo); }
    catch { throw new ReddoRefusedError("provider is not registered on the escrow contract"); }
    emit({ type: "reputation", provider: req.payTo, stats: reputationBefore });
    if (reputationBefore.key !== extra.providerKey) throw new ReddoRefusedError("provider receipt key differs from the on-chain key");
    const total = reputationBefore.served + reputationBefore.refunded + reputationBefore.violations;
    const failures = reputationBefore.refunded + reputationBefore.violations;
    if (total > 0 && failures / total > (o.maxFailureRate ?? 0.5)) throw new ReddoRefusedError(`provider reputation too low: ${failures}/${total} failed`);

    const { payload } = await client.createPaymentPayload(2, req);
    const nonce = BigInt((payload as unknown as ReddoPayload).nonce);
    const paymentPayload = { x402Version: 2, resource: pr.resource, accepted: req, payload } as unknown as PaymentPayload;

    let result: ReddoFetchResult = { reputationBefore };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? 20_000);
    try {
      const res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(paymentPayload) }, signal: ctl.signal });
      const body = Buffer.from(await res.arrayBuffer());
      const settled = res.headers.get("PAYMENT-RESPONSE");
      const depositTx = settled ? decodePaymentResponseHeader(settled).transaction : undefined;
      const id = res.headers.get("X-REDDO-ESCROW");
      result = { ...result, response: res, body, depositTx, escrowId: id ? BigInt(id) : undefined };
      emit({ type: "response", status: res.status });
    } catch {
      emit({ type: "timeout" }); // paid but no answer: recover the escrow id from the chain
    } finally { clearTimeout(timer); }

    result.escrowId ??= await escrowOf(cfg, o.buyer.publicKey(), nonce);
    if (result.escrowId === undefined) return result; // payment never settled; nothing to claim
    emit({ type: "paid", escrowId: result.escrowId, tx: result.depositTx });
    if (o.awaitFinality ?? true) {
      result.outcome = await settleEscrow(cfg, o.buyer, result.escrowId);
      emit({ type: "final", outcome: result.outcome });
    }
    return result;
  };
}
