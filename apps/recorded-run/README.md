# Recorded run (static)

A single static page that follows the system dark/light setting and replays the recorded testnet run (14 Dec 2026): the three outcomes (good, garbage, dead), the real transaction hashes as stellar.expert links, and the provider reputation changing. Nothing runs live. No backend, no keys, no build step. `index.html` is the exact HTML served at https://reddo-x402.vercel.app. It loads fonts from Google Fonts; everything else is inline.

Deploy to Vercel: import the repo, set **Root Directory** to `apps/recorded-run`, framework preset **Other**, no build command. Or `cd apps/recorded-run && npx vercel --prod`.
