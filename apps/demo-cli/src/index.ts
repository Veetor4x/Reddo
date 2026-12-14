// Agent demo: calls 3 paid endpoints on Stellar testnet and prints live tx links + the provider's reputation changing.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { explorerTx, readProvider, reddoFetch, ReddoRefusedError, type Provider } from "reddo-sdk";

const root = new URL("../../../", import.meta.url).pathname;
if (existsSync(root + ".env")) process.loadEnvFile(root + ".env");
const e = process.env;
const BASE = e.PROVIDER_URL ?? "http://localhost:4021";
const FAST = e.DEMO_FAST === "1"; // shorter deadlines + 1-ledger contest window: a full run takes about a minute
const ESCROW = (FAST ? e.ESCROW_CONTRACT_ID_FAST : e.ESCROW_CONTRACT_ID)!;
if (!ESCROW) throw new Error("missing escrow id in .env (run `pnpm run deploy:testnet`)");
const cfg = { escrow: ESCROW, rpcUrl: e.STELLAR_RPC_URL };
const buyer = Keypair.fromSecret(e.BUYER_SECRET!);
const providerPk = Keypair.fromSecret(e.PROVIDER_SECRET!).publicKey();

const kids: ChildProcess[] = [];
const up = async (url: string) => { for (let i = 0; i < 60; i++) { try { if ((await fetch(url)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 500)); } throw new Error(`${url} did not start`); };
async function startServers() {
  if (process.env.NO_SPAWN) return;
  for (const [dir, port] of [["apps/facilitator", 4022], ["apps/demo-provider", 4021]] as const) {
    const p = spawn("npx", ["tsx", "src/index.ts"], { cwd: root + dir, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, ESCROW_CONTRACT_ID: ESCROW, FACILITATOR_PORT: "4022", PORT: "4021" } });
    kids.push(p);
    await up(port === 4022 ? "http://localhost:4022/supported" : "http://localhost:4021/health");
  }
}
const fmt = (p: Provider) => `served=${p.served} refunded=${p.refunded} violations=${p.violations} bond=${Number(p.bond) / 1e7} XLM`;
const link = (h?: string) => (h ? explorerTx(h) : "-");
const xlm = (n: bigint) => `${Number(n) / 1e7} XLM`;

async function call(label: string, path: string, note: string) {
  console.log(`\n=== ${label}: GET ${path}  (${note})`);
  const fetchPaid = reddoFetch({ buyer, escrow: ESCROW, rpcUrl: e.STELLAR_RPC_URL, timeoutMs: FAST ? 6_000 : 15_000, onEvent: (ev) => {
    if (ev.type === "paid") console.log(`  paid -> escrow #${ev.escrowId}\n  deposit tx: ${link(ev.tx)}`);
    if (ev.type === "response") console.log(`  provider answered HTTP ${ev.status}`);
    if (ev.type === "timeout") console.log("  no answer in time - waiting for the escrow deadline, then refunding...");
  } });
  try {
    const r = await fetchPaid(BASE + path);
    if (r.body) console.log(`  body: ${r.body.toString().slice(0, 70)}`);
    if (r.outcome) console.log(`  RESULT: ${r.outcome.outcome.toUpperCase()}${r.outcome.slashed ? ` (bond slashed ${xlm(r.outcome.slashed)} to buyer)` : ""}\n  claim tx: ${link(r.outcome.tx)}`);
  } catch (err) {
    if (err instanceof ReddoRefusedError) console.log(`  REFUSED by reputation/safety check: ${err.message}`); else throw err;
  }
  console.log(`  reputation now: ${fmt(await readProvider(cfg, buyer.publicKey(), providerPk))}`);
}

try {
  await startServers();
  console.log(`Reddo demo on Stellar testnet${FAST ? " (DEMO_FAST)" : ""}\nescrow contract: ${cfg.escrow}\nprovider: ${providerPk}\nreputation at start: ${fmt(await readProvider(cfg, buyer.publicKey(), providerPk))}`);
  await call("1. GOOD", "/good", "serves the committed response");
  await call("2. GARBAGE", "/garbage", "committed a quote, serves garbage -> violation");
  await call("3. DEAD", "/dead", "never answers in time -> refund after deadline");
  console.log("\nDone. Every tx above is on stellar.expert (testnet).");
} finally { kids.forEach((k) => k.kill()); }
