import {
  Address, BASE_FEE, Keypair, Operation, TransactionBuilder, Transaction, authorizeEntry, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import {
  LEDGER_SECONDS, passphraseOf, pollTx, rpcOf, depositArgs, depositOp, type ChainConfig,
} from "./chain.js";
import { termsHash, type Terms } from "./terms.js";
import { randomBytes } from "node:crypto";

export const REDDO_SCHEME = "reddo";

/** Extra fields the provider puts in a `reddo` PaymentRequirements. */
export interface ReddoExtra {
  escrow: string;
  termsHash: string;
  terms: Terms;
  providerKey: string; // hex ed25519 receipt key (informational; the contract holds the real one)
  areFeesSponsored: true;
}
export interface ReddoPayload { transaction: string; nonce: string }

const nameOf = (fn: { toString(): string } | Uint8Array | string) => (typeof fn === "string" ? fn : fn instanceof Uint8Array ? Buffer.from(fn).toString() : String(fn));
const addrStr = (a: xdr.ScAddress) => Address.fromScAddress(a).toString();

/** Buyer side: build ONE deposit transaction whose single auth entry (deposit + nested transfer) the buyer signs. */
export class ReddoClientScheme {
  readonly scheme = REDDO_SCHEME;
  constructor(private readonly signer: Keypair, private readonly chain: { rpcUrl?: string; network?: string } = {}) {}

  async createPaymentPayload(x402Version: number, req: PaymentRequirements): Promise<Pick<PaymentPayload, "x402Version" | "payload">> {
    const extra = req.extra as unknown as ReddoExtra;
    const amount = BigInt(req.amount);
    // Never trust the provider's hash: recompute it from the terms we are about to sign.
    if (termsHash(amount, extra.terms) !== extra.termsHash) throw new Error("terms hash does not match terms");
    const cfg: ChainConfig = { ...this.chain, escrow: extra.escrow };
    const server = rpcOf(cfg);
    const nonce = BigInt("0x" + randomBytes(8).toString("hex"));
    const args = depositArgs({ buyer: this.signer.publicKey(), provider: req.payTo, token: req.asset, amount, termsHash: extra.termsHash, nonce, terms: extra.terms });
    // The tx source must NOT be the buyer, otherwise Soroban uses implicit source-account auth and no auth entry is produced.
    // payTo is used as a placeholder source; the facilitator rebuilds the transaction with its own account.
    const placeholder = await server.getAccount(req.payTo);
    const tx = new TransactionBuilder(placeholder, { fee: BASE_FEE, networkPassphrase: passphraseOf(cfg) })
      .addOperation(depositOp(extra.escrow, args)).setTimeout(req.maxTimeoutSeconds ?? 60).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`deposit simulation failed: ${sim.error}`);
    const { sequence } = await server.getLatestLedger();
    const validUntil = sequence + Math.ceil((req.maxTimeoutSeconds ?? 60) / LEDGER_SECONDS);
    const auth = [];
    for (const e of sim.result!.auth) auth.push(await authorizeEntry(e, this.signer, validUntil, passphraseOf(cfg))); // ONE signature
    const signedTx = new TransactionBuilder(await server.getAccount(req.payTo), { fee: BASE_FEE, networkPassphrase: passphraseOf(cfg) })
      .addOperation(depositOp(extra.escrow, args, auth)).setTimeout(req.maxTimeoutSeconds ?? 60).build();
    return { x402Version, payload: { transaction: signedTx.toXDR(), nonce: nonce.toString() } as unknown as Record<string, unknown> };
  }
}

export interface FacilitatorOptions {
  escrow: string;
  rpcUrl?: string;
  /** Hard cap on the Soroban resource fee we are willing to sponsor, in stroops. */
  maxTransactionFeeStroops?: number;
  /** Latest auth expiry we accept, in ledgers from now. */
  maxAuthLedgers?: number;
}

const invalid = (invalidReason: string, payer?: string, invalidMessage?: string): VerifyResponse => ({ isValid: false, invalidReason, payer, invalidMessage });

/**
 * Facilitator side of the `reddo` scheme. Strict allow-list: the only transaction it will sponsor is
 * `escrow.deposit(buyer, payTo, asset, amount, termsHash, nonce, terms)` for OUR escrow contract, authorised by
 * exactly one buyer auth entry whose only sub-invocation is `asset.transfer(buyer, escrow, amount)`.
 */
export class ReddoFacilitatorScheme {
  readonly scheme = REDDO_SCHEME;
  readonly caipFamily = "stellar:*";
  private readonly maxFee: number;
  private readonly maxAuthLedgers: number;
  private readonly signerMap: Map<string, Keypair>;

  constructor(signers: Keypair[], private readonly opts: FacilitatorOptions) {
    if (!signers.length) throw new Error("at least one signer required");
    this.signerMap = new Map(signers.map((s) => [s.publicKey(), s]));
    this.maxFee = opts.maxTransactionFeeStroops ?? 5_000_000; // 0.5 XLM
    this.maxAuthLedgers = opts.maxAuthLedgers ?? 120;
  }
  getExtra() { return { areFeesSponsored: true, escrow: this.opts.escrow }; }
  getSigners() { return [...this.signerMap.keys()]; }

  async verify(payload: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    return (await this.check(payload, req)).response;
  }

  /** Full verification; also returns the simulation so settle can reuse it. */
  private async check(payload: PaymentPayload, req: PaymentRequirements): Promise<{ response: VerifyResponse; sim?: rpc.Api.SimulateTransactionSuccessResponse; tx?: Transaction }> {
    const bad = (r: string, payer?: string, m?: string) => ({ response: invalid(r, payer, m) });
    try {
      if (req.scheme !== REDDO_SCHEME || payload.accepted?.scheme !== REDDO_SCHEME) return bad("unsupported_scheme");
      const extra = req.extra as unknown as ReddoExtra | undefined;
      if (!extra || extra.escrow !== this.opts.escrow) return bad("wrong_escrow_contract");
      const raw = payload.payload as unknown as Partial<ReddoPayload>;
      if (typeof raw?.transaction !== "string" || typeof raw?.nonce !== "string") return bad("malformed_payload");
      const amount = BigInt(req.amount);
      if (amount <= 0n) return bad("bad_amount");
      if (termsHash(amount, extra.terms) !== extra.termsHash) return bad("terms_hash_mismatch");

      const cfg: ChainConfig = { rpcUrl: this.opts.rpcUrl, network: req.network, escrow: this.opts.escrow };
      const tx = TransactionBuilder.fromXDR(raw.transaction, passphraseOf(cfg)) as Transaction;
      if (tx.operations.length !== 1) return bad("expected_single_operation");
      const op = tx.operations[0] as any;
      if (op.type !== "invokeHostFunction" || op.func?.type !== "hostFunctionTypeInvokeContract") return bad("wrong_operation");
      if (this.signerMap.has(tx.source)) return bad("source_is_facilitator");

      const call = op.func.invokeContract as xdr.InvokeContractArgs;
      if (addrStr(call.contractAddress) !== this.opts.escrow) return bad("wrong_contract");
      if (nameOf(call.functionName as any) !== "deposit") return bad("wrong_function");
      if (call.args.length !== 7) return bad("wrong_arg_count");
      const [buyer, provider, token, amt, th, nonce, terms] = call.args.map((a) => scValToNative(a));
      if (provider !== req.payTo) return bad("wrong_provider", buyer);
      if (token !== req.asset) return bad("wrong_asset", buyer);
      if (BigInt(amt) !== amount) return bad("wrong_amount", buyer);
      if (Buffer.from(th).toString("hex") !== extra.termsHash) return bad("wrong_terms_hash", buyer);
      if (String(nonce) !== raw.nonce) return bad("wrong_nonce", buyer);
      const t = extra.terms;
      if (terms.deadline_ledger !== t.deadlineLedger || terms.expected_status !== t.expectedStatus || Buffer.from(terms.expected_response_hash).toString("hex") !== t.expectedResponseHash)
        return bad("terms_do_not_match_requirements", buyer);
      if (this.signerMap.has(buyer)) return bad("buyer_is_facilitator", buyer);

      // Auth: exactly one entry, signed by the buyer, tree = deposit -> [asset.transfer(buyer, escrow, amount)] and nothing else.
      const auth = op.auth as xdr.SorobanAuthorizationEntry[];
      if (auth.length !== 1) return bad("expected_single_auth_entry", buyer);
      const entry = auth[0];
      const ctype = entry.credentials.type as string;
      if (ctype !== "sorobanCredentialsAddress" && ctype !== "sorobanCredentialsAddressV2") return bad("auth_not_address_credentials", buyer);
      const cred: any = (entry.credentials as any).address ?? (entry.credentials as any).addressV2;
      if (cred.delegates && cred.delegates.length > 0) return bad("auth_delegates_not_allowed", buyer); // protocol 30 delegated auth
      if (addrStr(cred.address) !== buyer) return bad("auth_signer_not_buyer", buyer);
      const { sequence } = await rpcOf(cfg).getLatestLedger();
      const expiry = Number(cred.signatureExpirationLedger);
      if (expiry < sequence) return bad("auth_expired", buyer);
      if (expiry > sequence + this.maxAuthLedgers) return bad("auth_expiry_too_far", buyer);
      const root: any = entry.rootInvocation;
      if (root.function.type !== "sorobanAuthorizedFunctionTypeContractFn") return bad("unexpected_auth_function", buyer);
      const rc = root.function.contractFn;
      if (addrStr(rc.contractAddress) !== this.opts.escrow || nameOf(rc.functionName) !== "deposit") return bad("unexpected_root_invocation", buyer);
      if (JSON.stringify(rc.args.map((a: xdr.ScVal) => a.toXDR("base64"))) !== JSON.stringify(call.args.map((a) => a.toXDR("base64")))) return bad("auth_args_differ_from_call", buyer);
      const subs: any[] = root.subInvocations;
      if (subs.length !== 1) return bad("unexpected_sub_invocations", buyer);
      const sub = subs[0];
      if (sub.subInvocations.length !== 0 || sub.function.type !== "sorobanAuthorizedFunctionTypeContractFn") return bad("unexpected_nested_invocations", buyer);
      const sc = sub.function.contractFn;
      const sargs = sc.args.map((a: xdr.ScVal) => scValToNative(a));
      if (addrStr(sc.contractAddress) !== req.asset || nameOf(sc.functionName) !== "transfer" || sargs.length !== 3 || sargs[0] !== buyer || sargs[1] !== this.opts.escrow || BigInt(sargs[2]) !== amount)
        return bad("unexpected_transfer", buyer);

      // Deadline sanity: must still be in the future so the escrow can be created.
      if (t.deadlineLedger <= sequence + 2) return bad("deadline_too_close", buyer);

      // Simulate as the facilitator would submit it (also proves the buyer signature, nonce freshness, balance).
      const signer = [...this.signerMap.values()][0];
      const server = rpcOf(cfg);
      const rebuilt = new TransactionBuilder(await server.getAccount(signer.publicKey()), { fee: BASE_FEE, networkPassphrase: passphraseOf(cfg) })
        .addOperation(Operation.invokeHostFunction({ func: op.func, auth: op.auth })).setTimeout(req.maxTimeoutSeconds ?? 60).build();
      const sim = await server.simulateTransaction(rebuilt);
      if (rpc.Api.isSimulationError(sim)) return bad("simulation_failed", buyer, sim.error);
      if (Number(sim.minResourceFee) > this.maxFee) return bad("fee_above_cap", buyer, `${sim.minResourceFee} > ${this.maxFee}`);
      return { response: { isValid: true, payer: buyer }, sim: sim as rpc.Api.SimulateTransactionSuccessResponse, tx: rebuilt };
    } catch (e) {
      return bad("unexpected_verify_error", undefined, (e as Error).message);
    }
  }

  async settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    const { response, sim, tx } = await this.check(payload, req);
    const fail = (errorReason: string, transaction = "", errorMessage?: string): SettleResponse => ({ success: false, network: req.network, transaction, errorReason, errorMessage, payer: response.payer });
    if (!response.isValid || !sim || !tx) return fail(response.invalidReason ?? "verification_failed", "", response.invalidMessage);
    try {
      const signer = [...this.signerMap.values()][0];
      const cfg: ChainConfig = { rpcUrl: this.opts.rpcUrl, network: req.network, escrow: this.opts.escrow };
      const server = rpcOf(cfg);
      const prepared = rpc.assembleTransaction(tx, sim).build();
      prepared.sign(signer);
      const sent = await server.sendTransaction(prepared);
      if (sent.status !== "PENDING") return fail("settle_submission_failed", "", `rpc status ${sent.status}`);
      const r = await pollTx(server, sent.hash);
      if (r.status !== "SUCCESS") return fail("settle_transaction_failed", sent.hash);
      const escrowId = scValToNative(r.returnValue!);
      return { success: true, transaction: sent.hash, network: req.network, payer: response.payer, extra: { escrowId: String(escrowId) } };
    } catch (e) {
      return fail("unexpected_settle_error", "", (e as Error).message);
    }
  }
}
