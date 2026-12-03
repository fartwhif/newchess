import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import QRCode from "qrcode";
import { encodeQr, qrRows, qrSvg } from "../src/qr.ts";
const TEXTS = [
  "a",
  "0000-000",
  "K7M2-Q9C",
  "H4TP-D7R2-H",
  "resume:0000-0000-0001-Q",
  "https://chess.example.org/w/0000-000",
  "https://chess.example.org/w/K7M2-Q9C",
  "https://chess.example.org/join/H4TP-D7R2-H",
  "https://chess.example.org/w/0000-000?g=2&x=1",
  "0123456789 ABCDEFGHJKLMNPQRSTVWXYZ",
];
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const rowsOf = (qr) => {
  const out = [];
  for (let r = 0; r < qr.modules.size; r++) {
    let line = "";
    for (let c = 0; c < qr.modules.size; c++) line += qr.modules.get(r, c) ? "1" : "0";
    out.push(line);
  }
  return out;
};
// The reference is asked for byte mode explicitly: this client encodes byte mode
// only, so comparing against its automatic mode picker would compare two different
// encodings of the same text rather than two encoders.
const seg = (text) => [{ data: text, mode: "byte" }];
const vectors = [];
let agree = 0;
let disagree = 0;
const bad = [];
for (const text of TEXTS) {
  for (const ecl of ["L", "M"]) {
    const base = QRCode.create(seg(text), { errorCorrectionLevel: ecl });
    const version = base.version;
    for (let mask = 0; mask < 8; mask++) {
      const ref = QRCode.create(seg(text), { version, errorCorrectionLevel: ecl, maskPattern: mask });
      const mine = encodeQr(text, { version, ecl, mask });
      const rr = rowsOf(ref);
      const mr = mine ? qrRows(mine) : [];
      if (mr.join("\n") === rr.join("\n")) agree++;
      else {
        disagree++;
        bad.push(`${text} v${version}/${ecl} m${mask}`);
      }
      // One vector per (text, level) at the reference's own chosen mask, plus
      // masks 0 and 4, so the pinned file covers the mask shapes a reader would
      // actually see without becoming a 64-row dump.
      if (mask !== 0 && mask !== 4 && mask !== base.maskPattern) continue;
      vectors.push({
        text, version, ecl, mask, size: ref.modules.size, sha: sha(rr.join("\n")), rows: rr,
        ...(vectors.length < 2 ? { svg: qrSvg(encodeQr(text, { version, ecl, mask })) } : {}),
      });
    }
  }
}
writeFileSync("scripts/qr-vectors.json", `${JSON.stringify(vectors, null, 1)}\n`);
console.log(`${vectors.length} vectors; byte-mode agreement ${agree}/${agree + disagree}`);
if (bad.length) console.log("disagreements:\n  " + bad.slice(0, 12).join("\n  "));
