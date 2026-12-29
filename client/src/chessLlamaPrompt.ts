import type { Projection, StreamEvent } from "./types.js";

export const CHESS_LLAMA_MAX_TOKENS = 256;
export const CHESS_LLAMA_STANDARD_START =
  "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

export type ChessLlamaPrompt =
  | { ok: true; prompt: string; truncated: boolean }
  | { ok: false; reason: string };

/**
 * Chess Llama consumes one UCI move per token. The demo starts with 0-1 when
 * its player is White and 1-0 when its player is Black; that is a color marker,
 * not a game result. Rebuild the log from server events, including undo events.
 */
export function chessLlamaPrompt(
  projection: Projection,
  events: StreamEvent[],
  color: "white" | "black",
  maxTokens = CHESS_LLAMA_MAX_TOKENS,
): ChessLlamaPrompt {
  const table = projection.table;
  if (!table || table.game !== "chess" || table.variant !== "standard") {
    return { ok: false, reason: "Chess Llama needs a standard chess game" };
  }
  if (table.start != null && table.start !== CHESS_LLAMA_STANDARD_START) {
    return { ok: false, reason: "Chess Llama needs a game from the standard start" };
  }

  const moves: string[] = [];
  const orderedEvents = [...events].sort((a, b) => a.seq - b.seq);
  for (const event of orderedEvents) {
    if (event.type === "game.move") {
      const uci = event.payload.uci;
      if (typeof uci !== "string" || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) {
        return { ok: false, reason: "Chess Llama could not read the game history" };
      }
      moves.push(uci);
    } else if (event.type === "game.undone") {
      const taken = Number(event.payload.taken ?? 0);
      const ply = Number(event.payload.ply);
      if (!Number.isSafeInteger(taken) || taken < 0 || !Number.isSafeInteger(ply) || ply < 0 || ply !== moves.length - taken) {
        return { ok: false, reason: "Chess Llama could not read the takeback" };
      }
      moves.length = ply;
    }
  }

  const prefix = color === "white" ? "0-1" : "1-0";
  const available = Math.max(0, maxTokens - 1);
  const truncated = moves.length > available;
  const retained = truncated ? moves.slice(moves.length - available) : moves;
  return { ok: true, prompt: [prefix, ...retained].join(" "), truncated };
}
