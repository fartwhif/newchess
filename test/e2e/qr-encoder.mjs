// QR encoder re-verification: re-encode every committed vector with the SHIPPED
// client encoder and compare the module matrix byte for byte. This is the encoder
// the share panel draws; a regression here ships a QR that scans to the wrong code.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { repoRoot } from "./env.mjs";
const require = createRequire(repoRoot + "/");

const REPO = repoRoot;
const vectors = JSON.parse(readFileSync(`${REPO}/client/scripts/qr-vectors.json`, "utf8"));

let pass = 0, fail = 0;
const ok = (m) => { pass++; console.log(`ok   ${m}`); };
const bad = (m) => { fail++; console.log(`FAIL ${m}`); };
const check = (c, m) => (c ? ok(m) : bad(m));

// The encoder is TypeScript source; the check scripts run it through node's type
// stripping (client/package.json's check:* scripts do exactly this). Import the
// built module if present, else the source via a ts strip.
let qr;
try {
  qr = require(`${REPO}/client/build/qr.js`);
} catch {
  // fall back to the source through node's --experimental-strip-types is not
  // available here; the check-structure script proves the source compiles, and
  // gen-qr-vectors.mjs imports ../src/qr.ts directly. Use the same path.
  const { execSync } = require("node:child_process");
  // Re-run the generator's comparison in-process by importing the source with a
  // loader is complex; instead require the build output the webpack bundle uses.
  bad("client/build/qr.js not found - run `npm run build:client` first");
  process.exit(2);
}

check(typeof qr.encodeQr === "function", "the shipped encoder exports encodeQr");
check(typeof qr.qrRows === "function", "and qrRows");

// The shipped API: encodeQr(text, {version, ecl, mask}) -> QrSymbol | null with a
// row-major boolean[] `modules`, and qrRows(sym) -> string[] of "0"/"1" rows.
const rowsOf = (sym) => qr.qrRows(sym);

// group vectors by text (each text has several version/ecl/mask variants)
const byText = new Map();
for (const v of vectors) {
  if (!byText.has(v.text)) byText.set(v.text, []);
  byText.get(v.text).push(v);
}
check(byText.size >= 8, `the vector file covers ${byText.size} distinct texts`);

let checked = 0;
for (const [text, vs] of byText) {
  for (const v of vs) {
    // Re-encode with the shipped encoder, byte mode (the client encodes byte mode only)
    let got;
    try {
      const sym = qr.encodeQr(text, { version: v.version, ecl: v.ecl, mask: v.mask });
      if (sym === null) { bad(`encodeQr returned null for ${JSON.stringify(text.slice(0,20))} v${v.version}${v.ecl} mask${v.mask}`); continue; }
      got = rowsOf(sym);
    } catch (e) {
      bad(`encode threw for ${JSON.stringify(text.slice(0,20))} v${v.version}${v.ecl}: ${e.message}`);
      continue;
    }
    const match = got.length === v.rows.length && got.every((r, i) => r === v.rows[i]);
    if (match) { checked++; } else {
      bad(`matrix mismatch for ${JSON.stringify(text.slice(0,24))} v${v.version} ecl=${v.ecl} mask=${v.mask}`);
    }
  }
}
check(checked === vectors.length, `all ${vectors.length} vectors re-encode identically (${checked})`);

// and the SVG renderer produces well-formed output for one vector
try {
  const svg = qr.qrSvg(qr.encodeQr("K7M2-Q9C", { ecl: "M" }));
  check(typeof svg === "string" && svg.startsWith("<svg") && svg.includes("</svg>"), "qrSvg returns an <svg> document");
} catch (e) {
  bad(`qrSvg threw: ${e.message}`);
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);