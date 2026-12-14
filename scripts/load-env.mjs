import { readFileSync, existsSync } from "node:fs";
const f = new URL("../.env", import.meta.url).pathname;
if (existsSync(f)) for (const l of readFileSync(f, "utf8").split("\n")) { const i = l.indexOf("="); if (i > 0 && !process.env[l.slice(0, i)]) process.env[l.slice(0, i)] = l.slice(i + 1); }
