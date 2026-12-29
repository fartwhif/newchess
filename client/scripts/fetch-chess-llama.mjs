import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const revision = "d711952b754de42fab314084659fe3a0d960c0b8";
const model = "lazy-guy12/chess-llama";
const modelDir = resolve(root, "public/models", model);
const wasmDir = resolve(root, "public/wasm");
const base = `https://huggingface.co/${model}/resolve/${revision}`;
const files = [
  "config.json",
  "generation_config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "special_tokens_map.json",
  "onnx/model_q4.onnx",
];
const expectedModelHash = "6a2cc2e5d3d7516bfe2a7a2188fd5895574723b9c05e5abc8a3876fa90636dcc";

async function download(path, destination) {
  const response = await fetch(`${base}/${path}`);
  if (!response.ok) throw new Error(`${response.status} fetching ${path}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, bytes);
  console.log(`${path}: ${bytes.byteLength} bytes`);
  return bytes;
}

for (const path of files) {
  const destination = resolve(modelDir, path);
  let existing = null;
  try {
    existing = new Uint8Array(await readFile(destination));
  } catch {
    // A missing local artifact is downloaded below.
  }
  if (!existing) await download(path, destination);
}
const modelBytes = new Uint8Array(await readFile(resolve(modelDir, "onnx/model_q4.onnx")));
const actualHash = createHash("sha256").update(modelBytes).digest("hex");
if (actualHash !== expectedModelHash) {
  throw new Error(`Chess Llama q4 SHA-256 is ${actualHash}, expected ${expectedModelHash}`);
}

for (const name of ["ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.jsep.wasm"]) {
  const source = resolve(root, "client/node_modules/onnxruntime-web/dist", name);
  const bytes = await readFile(source);
  await mkdir(wasmDir, { recursive: true });
  await writeFile(resolve(wasmDir, name), bytes);
  console.log(`${name}: ${bytes.byteLength} bytes`);
}
