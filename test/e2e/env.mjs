// Shared environment for the test/e2e harnesses. Nothing here is machine-specific:
// every value comes from the environment or a documented default, the same rule
// scripts/verify.sh follows (it reads CHESS_HOST and GATEWAY_SSH from .env and
// names no host itself).
//
//   NEWCHESS_BASE   the server under test, origin only, no trailing slash
//                   (default http://127.0.0.1:8123 - a local scratch server)
//   NEWCHESS_CHROME an executablePath for the browser; when unset, Playwright's
//                   bundled Chromium is used (npx playwright install chromium)
//   NEWCHESS_NODE_MODULES  where `playwright` resolves (default: this repo's root
//                   node_modules, then client/node_modules)
//
// The browser harnesses drive a REAL server over HTTP; the API harnesses take the
// base URL as argv[2] so they can point at a scratch server on any port.

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "..", "..");

/** Read a value from the repo's .env without pulling in a dotenv dependency. */
function fromEnvFile(key) {
  try {
    const txt = require("node:fs").readFileSync(path.join(repoRoot, ".env"), "utf8");
    const m = new RegExp(`^${key}=(.*)$`, "m").exec(txt);
    if (m) return m[1].trim().replace(/^["']|["']$/g, "");
  } catch { /* no .env - fine */ }
  return undefined;
}
const require = createRequire(import.meta.url);

/** The origin under test. CHESS_HOST from .env is a bare hostname; the harnesses
 *  talk to it over https when it is set, and to a local scratch server otherwise. */
export function baseUrl() {
  if (process.env.NEWCHESS_BASE) return process.env.NEWCHESS_BASE.replace(/\/+$/, "");
  const host = process.env.CHESS_HOST || fromEnvFile("CHESS_HOST");
  if (host) return `https://${host}`;
  return "http://127.0.0.1:8123";
}

/** The `chromium` export of whichever `playwright` resolves first: the repo root,
 *  then client/node_modules, then NEWCHESS_NODE_MODULES. Throws with the install
 *  instruction when none of them has it. */
export function playwrightChromium() {
  const candidates = [
    path.join(repoRoot, "node_modules"),
    path.join(repoRoot, "client", "node_modules"),
    process.env.NEWCHESS_NODE_MODULES,
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      const req = createRequire(path.join(dir, "noop.js"));
      const pw = req("playwright");
      if (pw && pw.chromium) return pw.chromium;
    } catch { /* try the next */ }
  }
  throw new Error(
    "playwright is not installed. Add it as a dev dependency (npm i -D playwright " +
    "in the repo root or client/) and run `npx playwright install chromium`, or point " +
    "NEWCHESS_NODE_MODULES at a node_modules that has it.",
  );
}

/** The browser executable, or undefined to let Playwright use its bundled one. */
export function chromePath() {
  return process.env.NEWCHESS_CHROME || undefined;
}

/** Launch options shared by every browser harness. */
export function launchOptions(extraArgs = []) {
  const exe = chromePath();
  const args = ["--no-sandbox", "--disable-dev-shm-usage", ...extraArgs];
  return exe ? { executablePath: exe, headless: true, args } : { headless: true, args };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` in the page until it returns truthy or the timeout lands. */
export async function waitFn(page, fn, timeout = 15000, step = 200) {
  const t0 = Date.now();
  let lastErr = "";
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn)) return true; } catch (e) { lastErr = String((e && e.message) || e); }
    await sleep(step);
  }
  if (lastErr) console.log("   [waitFn] timed out; last error:", lastErr);
  return false;
}

/** The pass/fail tally every harness prints, so a run reads the same everywhere. */
export function makeTally() {
  let pass = 0, fail = 0;
  return {
    ok: (m) => { pass++; console.log(`ok   ${m}`); },
    bad: (m) => { fail++; console.log(`FAIL ${m}`); },
    check: (c, m) => (c ? (pass++, console.log(`ok   ${m}`)) : (fail++, console.log(`FAIL ${m}`))),
    summary: () => { console.log(`\n${pass} pass, ${fail} fail`); return fail ? 1 : 0; },
    get pass() { return pass; },
    get fail() { return fail; },
  };
}