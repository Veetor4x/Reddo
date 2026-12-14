// Mobile demo page server. Runs everything in-process against Stellar testnet:
// facilitator (exact + reddo), a freshly registered demo provider, and an agent using reddoFetch.
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import express from "express";
import { createFacilitatorApp } from "reddo-facilitator/app";
import { createProviderApp } from "reddo-demo-provider/app";
import { explorerTx, readProvider, reddoFetch, ReddoRefusedError, registerProvider, type GateEvent, type Provider } from "reddo-sdk";

const root = new URL("../../../", import.meta.url).pathname;
if (existsSync(root + ".env")) process.loadEnvFile(root + ".env");
const e = process.env;
const need = (k: string) => { const v = e[k]; if (!v) throw new Error(`missing env ${k} (run \`pnpm deploy\`)`); return v; };
const cfgFor = (fast: boolean) => ({ escrow: need(fast ? "ESCROW_CONTRACT_ID_FAST" : "ESCROW_CONTRACT_ID"), rpcUrl: e.STELLAR_RPC_URL });
const cfg = cfgFor(false);
const buyer = Keypair.fromSecret(need("BUYER_SECRET"));
const BOND = 5_0000000n; // 5 XLM per demo provider
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const listen = (app: express.Express) => new Promise<{ url: string; close: () => void }>((res) => {
  const s = app.listen(0, "127.0.0.1", () => res({ url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => s.close() }));
});
// One facilitator per escrow instance (the facilitator only sponsors deposits into ITS escrow).
const facilitators = new Map<string, { url: string; close: () => void }>();
async function facilitatorFor(escrow: string) {
  if (!facilitators.has(escrow)) facilitators.set(escrow, await listen(createFacilitatorApp({ secret: need("FACILITATOR_STELLAR_PRIVATE_KEY"), escrow, rpcUrl: cfg.rpcUrl })));
  return facilitators.get(escrow)!;
}

type Send = (ev: Record<string, unknown>) => void;
const repOf = (p: Provider) => ({ served: p.served, refunded: p.refunded, violations: p.violations, bond: Number(p.bond) / 1e7 });
const tx = (hash: string) => ({ hash, url: explorerTx(hash) });

async function friendbot(pk: string) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pk}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
  await sleep(2500);
}

async function run(send: Send, fast: boolean) {
  const cfg = cfgFor(fast);
  const facilitator = await facilitatorFor(cfg.escrow);
  // Setup (labelled on the page): a brand-new provider, so its on-chain reputation starts at zero.
  const provider = Keypair.random();
  const receiptSeed = randomBytes(32);
  const receiptKey = Keypair.fromRawEd25519Seed(receiptSeed);
  send({ type: "setup", text: "Creating a fresh demo provider on testnet (funded by Friendbot) and registering it with a 5 XLM bond..." });
  await friendbot(provider.publicKey());
  const reg = await registerProvider(cfg, provider, Buffer.from(receiptKey.rawPublicKey()), need("TOKEN_CONTRACT_ID"), BOND);
  send({ type: "setup", text: `Provider ${provider.publicKey()} registered.`, tx: tx(reg.hash) });
  const rep = async () => repOf(await readProvider(cfg, buyer.publicKey(), provider.publicKey()));
  send({ type: "rep", rep: await rep() });

  let current = "";
  const onEvent = (ev: GateEvent) => {
    if (ev.type === "settled") send({ type: "tx", id: current, kind: "deposit (escrow created)", ...tx(ev.tx) });
    if (ev.type === "delivered") send({ type: "tx", id: current, kind: `signed receipt submitted (HTTP ${ev.status})`, ...tx(ev.tx) });
  };
  const prov = await listen(createProviderApp({
    escrow: cfg.escrow, asset: need("TOKEN_CONTRACT_ID"), rpcUrl: cfg.rpcUrl, facilitatorUrl: facilitator.url, fast,
    providerSecret: provider.secret(), receiptSecretHex: receiptSeed.toString("hex"), onEvent,
  }));

  try {
    for (const [id, path, note] of [
      ["good", "/good", "Provider serves the response it committed to."],
      ["garbage", "/garbage", "Provider committed to a quote but serves garbage."],
      ["dead", "/dead", "Provider never answers in time."],
    ] as const) {
      current = id;
      send({ type: "step", id, status: "running", text: note });
      const pay = reddoFetch({ buyer, escrow: cfg.escrow, rpcUrl: cfg.rpcUrl, timeoutMs: fast ? 6_000 : 15_000, onEvent: (ev) => {
        if (ev.type === "response") send({ type: "step", id, status: "running", text: `Provider answered HTTP ${ev.status}. Settling escrow...` });
        if (ev.type === "timeout") send({ type: "step", id, status: "running", text: "No answer in time. Waiting for the on-chain deadline, then refunding..." });
      } });
      try {
        const r = await pay(prov.url + path);
        const o = r.outcome;
        if (o?.tx) send({ type: "tx", id, kind: o.outcome === "released" ? "release (provider paid)" : o.outcome === "refunded" ? "refund (after deadline)" : "claim_violation (refund + bond slash)", ...tx(o.tx) });
        const text = o?.outcome === "released" ? "Paid: delivered as committed, escrow released to provider."
          : o?.outcome === "violation" ? `Violation: buyer refunded and ${Number(o.slashed ?? 0n) / 1e7} XLM of the provider's bond slashed to buyer.`
          : o?.outcome === "refunded" ? "Auto-refund: no signed receipt before the deadline, buyer refunded." : "No result";
        send({ type: "step", id, status: o?.outcome ?? "error", text, body: r.body?.toString().slice(0, 80) });
      } catch (err) {
        send({ type: "step", id, status: err instanceof ReddoRefusedError ? "refused" : "error", text: (err as Error).message });
      }
      send({ type: "rep", rep: await rep() });
    }
  } finally { prov.close(); }
  send({ type: "done" });
}

const app = express();
let busy = false;
app.use(express.static(new URL("../public", import.meta.url).pathname));
app.get("/api/info", (_req, res) => res.json({ network: "Stellar testnet", escrow: cfg.escrow, token: "native XLM (testnet)", escrowUrl: `https://stellar.expert/explorer/testnet/contract/${cfg.escrow}`, fastAvailable: Boolean(e.ESCROW_CONTRACT_ID_FAST) }));
app.get("/api/run", async (req, res) => {
  if (busy) { res.status(409).json({ error: "a run is already in progress" }); return; }
  busy = true;
  res.set({ "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }).flushHeaders();
  const send: Send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  try { await run(send, req.query.fast === "1"); } catch (err) { send({ type: "fatal", text: (err as Error).message }); }
  finally { busy = false; res.end(); }
  req.on("close", () => undefined);
});
const port = Number(e.WEB_PORT ?? 4030);
app.listen(port, () => console.log(`Reddo demo page: http://localhost:${port}`));
