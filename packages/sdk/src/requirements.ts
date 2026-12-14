import type { PaymentRequirements } from "@x402/core/types";
import { TESTNET } from "./chain.js";
import { REDDO_SCHEME, type ReddoExtra } from "./scheme.js";
import { termsHash, ZERO_HASH, type Terms } from "./terms.js";

export interface ReddoRequirementsInput {
  network?: string; escrow: string; asset: string; amount: bigint; payTo: string; providerKey: string;
  deadlineLedger: number; expectedStatus?: number; expectedResponseHash?: string; maxTimeoutSeconds?: number;
}

/** Build the `reddo` entry for a 402 `accepts` array. */
export function reddoRequirements(i: ReddoRequirementsInput): PaymentRequirements {
  const terms: Terms = { deadlineLedger: i.deadlineLedger, expectedStatus: i.expectedStatus ?? 200, expectedResponseHash: i.expectedResponseHash ?? ZERO_HASH };
  const extra: ReddoExtra = { escrow: i.escrow, terms, termsHash: termsHash(i.amount, terms), providerKey: i.providerKey, areFeesSponsored: true };
  return { scheme: REDDO_SCHEME, network: (i.network ?? TESTNET) as `${string}:${string}`, asset: i.asset, amount: i.amount.toString(), payTo: i.payTo, maxTimeoutSeconds: i.maxTimeoutSeconds ?? 60, extra: extra as unknown as Record<string, unknown> };
}
