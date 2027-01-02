export const CHESS_LLAMA_LEVELS = ["hard", "intermediate", "easy", "veryEasy"] as const;
export type ChessLlamaLevel = (typeof CHESS_LLAMA_LEVELS)[number];

export function chessLlamaLevel(raw: string | null | undefined): ChessLlamaLevel {
  const name = String(raw ?? "").trim().toLowerCase();
  const aliases: Record<string, ChessLlamaLevel> = {
    hard: "hard", "0": "hard",
    intermediate: "intermediate", "1": "intermediate",
    easy: "easy", "2": "easy",
    "very easy": "veryEasy", veryeasy: "veryEasy", "3": "veryEasy",
  };
  return aliases[name] ?? "intermediate";
}

export function chessLlamaLevelIndex(level: ChessLlamaLevel): number {
  return CHESS_LLAMA_LEVELS.indexOf(level);
}

/**
 * Match the upstream demo: predictions arrive in descending logit order,
 * including non-move vocabulary tokens. Scan from the selected rank toward the
 * best move, then continue through the remaining ranks.
 */
export function chooseChessLlamaMove(
  predictions: readonly string[],
  legalUcis: readonly string[],
  level: ChessLlamaLevel,
): string | null {
  const legal = new Set(legalUcis);
  const middle = chessLlamaLevelIndex(level);
  for (let index = middle; index >= 0; index--) {
    const prediction = predictions[index];
    if (prediction && legal.has(prediction)) return prediction;
  }
  for (let index = middle + 1; index < predictions.length; index++) {
    const prediction = predictions[index];
    if (prediction && legal.has(prediction)) return prediction;
  }
  return null;
}
