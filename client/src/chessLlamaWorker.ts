import {
  env,
  LlamaForCausalLM,
  LlamaTokenizer,
  type PreTrainedTokenizer,
} from "@huggingface/transformers";
import { chessLlamaLevel, chooseChessLlamaMove, type ChessLlamaLevel } from "./chessLlamaLevels.js";

export const CHESS_LLAMA_MODEL = "lazy-guy12/chess-llama";
export const CHESS_LLAMA_REVISION = "d711952b754de42fab314084659fe3a0d960c0b8";

export type ChessLlamaRequest =
  | { id: number; type: "load" }
  | { id: number; type: "choose"; prompt: string; legalUcis: string[]; level: ChessLlamaLevel };

export type ChessLlamaResponse =
  | { id: number; type: "progress"; file: string; loaded: number; total: number }
  | { id: number; type: "ready" }
  | { id: number; type: "move"; uci: string | null }
  | { id: number; type: "error"; message: string };

env.allowLocalModels = true;
env.allowRemoteModels = false;
env.localModelPath = "/models/";
env.useFS = false;
env.useFSCache = false;
env.useBrowserCache = true;
if (env.backends.onnx.wasm) {
  env.backends.onnx.wasm.wasmPaths = "/wasm/";
  env.backends.onnx.wasm.numThreads = 1;
  env.backends.onnx.wasm.proxy = false;
}

 let tokenizerPromise: Promise<PreTrainedTokenizer> | null = null;
 let modelPromise: Promise<LlamaForCausalLM> | null = null;
 let loadPromise: Promise<void> | null = null;

function post(message: ChessLlamaResponse): void {
  self.postMessage(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reportProgress(id: number, progress: { file?: string; loaded?: number; total?: number }): void {
  post({ id, type: "progress", file: progress.file ?? "model", loaded: Number(progress.loaded ?? 0), total: Number(progress.total ?? 0) });
}

 function loadModel(id: number): Promise<void> {
   if (loadPromise) return loadPromise;
   if (!tokenizerPromise) {
    tokenizerPromise = LlamaTokenizer.from_pretrained(CHESS_LLAMA_MODEL, {
      revision: CHESS_LLAMA_REVISION,
      local_files_only: true,
      progress_callback: (progress: { file?: string; loaded?: number; total?: number }) => reportProgress(id, progress),
    });
  }
  if (!modelPromise) {
    modelPromise = LlamaForCausalLM.from_pretrained(CHESS_LLAMA_MODEL, {
      revision: CHESS_LLAMA_REVISION,
      local_files_only: true,
      device: "wasm",
      dtype: "q4",
      model_file_name: "model",
      progress_callback: (progress: { file?: string; loaded?: number; total?: number }) => reportProgress(id, progress),
    });
  }
  loadPromise = Promise.all([tokenizerPromise, modelPromise]).then(() => undefined);
  loadPromise.catch(() => {
    loadPromise = null;
    tokenizerPromise = null;
    modelPromise = null;
  });
  return loadPromise;
 }

async function choose(request: Extract<ChessLlamaRequest, { type: "choose" }>): Promise<void> {
  await loadModel(request.id);
  const [tokenizer, model] = await Promise.all([tokenizerPromise, modelPromise]);
  if (!tokenizer || !model) throw new Error("Chess Llama did not finish loading");
  const inputs = await tokenizer(request.prompt, { add_special_tokens: false });
  const { logits } = await model(inputs);
  if (!logits || logits.dims.length !== 3 || logits.dims[1] < 1) {
    throw new Error("Chess Llama returned an unexpected logits shape");
  }
  const sequenceLength = logits.dims[1];
  const vocabularySize = logits.dims[2];
  const scores = logits.data as Float32Array;
  const offset = (sequenceLength - 1) * vocabularySize;
  const candidates: { text: string; score: number; index: number }[] = [];
  for (let index = 0; index < vocabularySize; index++) {
    const text = tokenizer.decode([index], { skip_special_tokens: true }).trim();
    candidates.push({ text, score: Number(scores[offset + index]), index });
  }
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  const level = chessLlamaLevel(request.level);
  const uci = chooseChessLlamaMove(candidates.map((candidate) => candidate.text), request.legalUcis, level);
  post({ id: request.id, type: "move", uci });
}

self.onmessage = async (event: MessageEvent<ChessLlamaRequest>) => {
  const request = event.data;
  try {
    if (request.type === "load") {
      await loadModel(request.id);
      post({ id: request.id, type: "ready" });
    } else {
      await choose(request);
    }
  } catch (error) {
    loadPromise = null;
    tokenizerPromise = null;
    modelPromise = null;
    post({ id: request.id, type: "error", message: errorMessage(error) });
  }
 };
