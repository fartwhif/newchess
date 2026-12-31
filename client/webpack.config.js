// The client bundle: the tsc output of `client/src`, minified into one hashed
// file in `public/`.
//
// Two decisions here are load-bearing rather than stylistic.
//
// (1) The filename carries a content hash. `verify.sh` asserts that
// `index.html` references exactly the file this build emitted and that its sha256
// matches `scripts/bundle-sha256.txt`, which is only possible if the name changes
// when the bytes do; a fixed `index.js` would let a stale bundle ship under a name
// that still matched the assert. It is also what lets the shipped file be served
// `public, max-age=31536000, immutable`.
//
// (2) There is no `ProvidePlugin` any more. Its only reason to exist was jQuery,
// and the jQuery is gone: `display.ts` paints squares with `document.getElementById`
// and `classList`, and the transports are `fetch`, `WebSocket` and `EventSource`.
// So the bundle is the tree and nothing else.
//
// `clean` stays false inside `output` (webpack 5.75.0 rejects a top-level `clean`):
// this output directory also holds the hand-written `index.html`, `about.html`,
// `css/` and `img/`, which `clean: true` would delete.
const path = require("path");

const publicDir = path.resolve(__dirname, "..", "public");
const shared = {
  mode: "production",
  output: { path: publicDir, clean: false },
};

module.exports = [
  {
    ...shared,
    name: "main",
    entry: "./build/main.js",
    output: {
      ...shared.output,
      filename: "main.[contenthash:8].js",
      chunkFilename: "three.[contenthash:8].js",
    },
    optimization: { splitChunks: false },
    plugins: [],
  },
  {
    ...shared,
    name: "chess-llama-worker",
    entry: "./build/chessLlamaWorker.js",
    target: "webworker",
    output: {
      ...shared.output,
      filename: "chess-llama.worker.js",
      chunkFilename: "chess-llama.[id].js",
    },
    optimization: { splitChunks: false, runtimeChunk: false },
    plugins: [],
  },
];
