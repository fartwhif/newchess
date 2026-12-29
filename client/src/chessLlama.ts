import type { ChessLlamaRequest, ChessLlamaResponse } from "./chessLlamaWorker.js";
import type { ChessLlamaLevel } from "./chessLlamaLevels.js";

export interface ChessLlamaClient {
  choose(
    prompt: string,
    legalUcis: string[],
    level: ChessLlamaLevel,
    onProgress?: (loaded: number, total: number, file: string) => void,
  ): Promise<string | null>;
  dispose(): void;
}

interface PendingRequest {
  resolve: (move: string | null) => void;
  reject: (error: Error) => void;
  onProgress?: (loaded: number, total: number, file: string) => void;
  kind: "load" | "choose";
}

/** Main-thread handle for the lazy worker; Transformers.js stays out of the UI bundle. */
export class WorkerChessLlamaClient implements ChessLlamaClient {
  private readonly worker: Worker;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private disposed = false;
  private modelLoad: Promise<void> | null = null;

  constructor() {
    this.worker = new Worker("/chess-llama.worker.js");
    this.worker.onmessage = (event: MessageEvent<ChessLlamaResponse>) => this.onMessage(event.data);
    this.worker.onerror = (event: ErrorEvent) => this.fail(new Error(event.message || "Chess Llama worker failed"));
    this.worker.onmessageerror = () => this.fail(new Error("Chess Llama worker returned an unreadable message"));
  }

  choose(
    prompt: string,
    legalUcis: string[],
    level: ChessLlamaLevel,
    onProgress?: (loaded: number, total: number, file: string) => void,
  ): Promise<string | null> {
    if (this.disposed) return Promise.reject(new Error("Chess Llama worker is stopped"));
    return this.load(onProgress).then(() => {
      if (this.disposed) throw new Error("Chess Llama worker is stopped");
      const id = this.nextId++;
      let resolve!: (move: string | null) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<string | null>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      this.pending.set(id, { resolve, reject, onProgress, kind: "choose" });
      this.worker.postMessage({ id, type: "choose", prompt, legalUcis, level } satisfies ChessLlamaRequest);
      return promise;
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.fail(new Error("Chess Llama worker is stopped"));
    this.worker.terminate();
  }

  private load(onProgress?: (loaded: number, total: number, file: string) => void): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Chess Llama worker is stopped"));
    if (!this.modelLoad) {
      const id = this.nextId++;
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      this.modelLoad = promise;
      this.pending.set(id, { resolve: () => resolve(), reject, onProgress, kind: "load" });
      this.worker.postMessage({ id, type: "load" } satisfies ChessLlamaRequest);
      promise.catch(() => {
        this.modelLoad = null;
      });
    }
    return this.modelLoad;
  }

  private onMessage(message: ChessLlamaResponse): void {
    const request = this.pending.get(message.id);
    if (!request) return;
    if (message.type === "progress") {
      request.onProgress?.(message.loaded, message.total, message.file);
      return;
    }
    this.pending.delete(message.id);
    if (message.type === "ready") request.resolve(null);
    else if (message.type === "move") request.resolve(message.uci);
    else request.reject(new Error(message.message));
  }

  private fail(error: Error): void {
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
}
