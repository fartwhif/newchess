import { fetchEvents } from "./cmd.js";
import { chessLlamaPrompt, type ChessLlamaPrompt } from "./chessLlamaPrompt.js";
import type { Projection, Side, StreamEvent } from "./types.js";

export interface ChessLlamaHistory {
  prompt: ChessLlamaPrompt;
}


/** Session tails are deltas; the public watch-code log is the complete prompt. */
export async function loadChessLlamaHistory(
  projection: Projection,
  watchCode: string | null,
  color: Side,
): Promise<ChessLlamaHistory> {
  const gameNo = projection.table?.gameNo ?? 0;
  if (!watchCode || !Number.isSafeInteger(gameNo) || gameNo < 1) {
    return { prompt: { ok: false, reason: "Chess Llama needs a game in play" } };
  }
  const response = await fetchEvents(watchCode, 1, null, gameNo);
  if (response.ok !== true || !Array.isArray(response.events)) {
    return { prompt: { ok: false, reason: "Chess Llama could not load the game history" } };
  }
  return { prompt: chessLlamaPrompt(projection, response.events as StreamEvent[], color) };
}
