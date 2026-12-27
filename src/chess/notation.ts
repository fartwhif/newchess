import {
  applyMove,
  classifyEnd,
  inCheck,
  legalMoves,
  type GameState,
  type MoveRec,
} from "./rules.js";

/** The three textual forms a move can have at a transport or file boundary. */
export type NotationFormat = "san" | "fide" | "uci";

export interface NotationMove {
  /** PGN/Standard Algebraic Notation, including check or checkmate. */
  san: string;
  /** FIDE Appendix C long algebraic notation, including check or checkmate. */
  fide: string;
  /** UCI coordinate notation, with a lowercase promotion letter. */
  uci: string;
}

export type MoveTextErrorCode = "bad_command" | "illegal_move" | "bad_promotion";

export type MoveTextResult =
  | { move: MoveRec; notation: NotationMove }
  | { error: string; code: MoveTextErrorCode };

const PIECE_LETTER: Record<string, string> = {
  king: "K",
  queen: "Q",
  rook: "R",
  bishop: "B",
  knight: "N",
};

const PROMOTION_UCI: Record<string, string> = {
  queen: "q",
  rook: "r",
  bishop: "b",
  knight: "n",
};

function kindOf(type: string): string {
  return type.split("-")[0] ?? type;
}

function isPawn(move: MoveRec): boolean {
  return move.promotes || kindOf(move.type) === "pawn";
}

function promotionSuffix(move: MoveRec, equals: boolean): string {
  if (!move.promotes) {
    return "";
  }
  const letter = PIECE_LETTER[kindOf(move.type)];
  return letter ? `${equals ? "=" : ""}${letter}` : "";
}

/** The coordinate form is kept here as a fallback for reconstructed old records. */
function coordinateOf(move: MoveRec): string {
  return `${move.from}${move.to}${move.promotes ? PROMOTION_UCI[kindOf(move.type)] ?? "" : ""}`;
}

function castlingBase(move: MoveRec, zeroes: boolean): string {
  const kingside = move.to === "g1" || move.to === "g8";
  if (zeroes) {
    return kingside ? "0-0" : "0-0-0";
  }
  return kingside ? "O-O" : "O-O-O";
}

/**
 * Disambiguate a non-pawn move against the other fully legal moves to its
 * destination. File is preferred, then rank, then the complete origin square.
 */
function disambiguation(legal: MoveRec[], move: MoveRec): string {
  if (isPawn(move)) {
    return "";
  }
  const rivals = legal.filter(
    (other) =>
      other.from !== move.from &&
      other.to === move.to &&
      other.type === move.type,
  );
  if (rivals.length === 0) {
    return "";
  }
  const file = move.from[0];
  const rank = move.from[1];
  if (rivals.every((other) => other.from[0] !== file)) {
    return file;
  }
  if (rivals.every((other) => other.from[1] !== rank)) {
    return rank;
  }
  return move.from;
}

function sanBase(legal: MoveRec[], move: MoveRec): string {
  if (move.castle) {
    return castlingBase(move, false);
  }
  const promotion = promotionSuffix(move, true);
  if (isPawn(move)) {
    return move.captures
      ? `${move.from[0]}x${move.to}${promotion}`
      : `${move.to}${promotion}`;
  }
  const letter = PIECE_LETTER[kindOf(move.type)] ?? "";
  return `${letter}${disambiguation(legal, move)}${move.captures ? "x" : ""}${move.to}`;
}

function fideBase(move: MoveRec): string {
  if (move.castle) {
    return castlingBase(move, true);
  }
  const promotion = promotionSuffix(move, false);
  if (isPawn(move)) {
    return `${move.from}${move.captures ? "x" : ""}${move.to}${promotion}`;
  }
  const letter = PIECE_LETTER[kindOf(move.type)] ?? "";
  return `${letter}${move.from}${move.captures ? "x" : ""}${move.to}${promotion}`;
}

function suffixFor(before: GameState, move: MoveRec): string {
  const after = applyMove(before, move);
  if (!inCheck(after, after.turn)) {
    return "";
  }
  return classifyEnd(after)?.kind === "mate" ? "#" : "+";
}

/** Render one already legal move in all three forms. */
export function moveNotation(
  before: GameState,
  legal: MoveRec[],
  move: MoveRec,
): NotationMove {
  const suffix = suffixFor(before, move);
  return {
    san: `${sanBase(legal, move)}${suffix}`,
    fide: `${fideBase(move)}${suffix}${move.ep ? " e.p." : ""}`,
    uci: coordinateOf(move),
  };
}

/** Render a move using the engine's own fully legal move list. */
export function notationForMove(before: GameState, move: MoveRec): NotationMove {
  return moveNotation(before, legalMoves(before, before.turn), move);
}

/**
 * Normalize harmless input variation without changing the move's meaning.
 * Piece letters are lowercased for comparison; square files remain distinguishable
 * from piece letters because the generated forms are compared as whole strings.
 */
export function normalizeMoveText(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  let text = value.trim().toLowerCase().replace(/\s+/g, "");
  // FIDE uses zeroes for castling; PGN/SAN uses the letter O.
  text = text.replace(/0/g, "o");
  // En passant is optional in both accepted textual grammars.
  text = text.replace(/(?:e\.p\.?|ep\.?)$/, "");
  text = text.replace(/[+#]+$/, "");
  text = text.replace(/(?:e\.p\.?|ep\.?)$/, "");
  // Captures and promotion equals signs are optional on input.
  text = text.replace(/=/g, "").replace(/x/g, "");
  // The old coordinate spelling used K for a knight promotion; no king promotion
  // exists, so this is an unambiguous legacy alias for UCI's n.
  if (/^[a-h][1-8][a-h][1-8]k$/.test(text)) {
    text = `${text.slice(0, 4)}n`;
  }
  return text;
}

function formsFor(
  move: MoveRec,
  notation: NotationMove,
  format: NotationFormat | "auto",
): string[] {
  const forms: string[] = [];
  if (format === "uci" || format === "auto") {
    forms.push(notation.uci);
  }
  if (format === "san" || format === "auto") {
    forms.push(notation.san, notation.fide, notation.uci, coordinateOf(move));
  }
  if (format === "fide" || format === "auto") {
    forms.push(notation.fide, notation.uci, coordinateOf(move));
  }
  return [...new Set(forms.map(normalizeMoveText))].filter(Boolean);
}

function promotionBaseForms(move: MoveRec, notation: NotationMove): string[] {
  const withoutSanPromotion = notation.san.replace(/=[QRBN](?:[+#])?$/i, "");
  const withoutFidePromotion = notation.fide.replace(/[QRBN](?: e\.p\.)?(?:[+#])?$/i, "");
  return [
    move.to,
    `${move.from}${move.to}`,
    `${move.from[0]}${move.to}`,
    `${move.from[0]}x${move.to}`,
    withoutSanPromotion,
    withoutFidePromotion,
    coordinateOf(move).slice(0, 4),
  ].map(normalizeMoveText);
}

function promotionInputCandidates(
  entries: { move: MoveRec; notation: NotationMove }[],
  raw: string,
  format: NotationFormat | "auto",
): { move: MoveRec; notation: NotationMove }[] {
  const withoutSuffix = raw.replace(/[+#]+$/, "").replace(/(?:e\.p\.?|ep\.?)$/, "");
  const suffixMatch = /(?:=)?([qrbnk])$/i.exec(withoutSuffix);
  const suffix = suffixMatch?.[1]?.toLowerCase() ?? "";
  const base = suffix
    ? withoutSuffix.slice(0, withoutSuffix.length - suffix.length - (withoutSuffix.includes("=") ? 1 : 0))
    : withoutSuffix;
  const normalizedBase = normalizeMoveText(base);
  const normalizedRaw = normalizeMoveText(raw);
  if (suffix && normalizeMoveText(`${normalizedBase}${suffix}`) !== normalizedRaw) {
    return [];
  }
  const candidates = entries.filter(({ move }) => move.promotes);
  const accepted = (move: MoveRec, notation: NotationMove): boolean => {
    if (format === "uci") {
      return normalizeMoveText(notation.uci).slice(0, 4) === normalizedBase;
    }
    if (format === "fide") {
      return promotionBaseForms(move, notation).includes(normalizedBase) && normalizedBase.startsWith(move.from);
    }
    return promotionBaseForms(move, notation).includes(normalizedBase);
  };
  const baseMatches = candidates.filter(({ move, notation }) => accepted(move, notation));
  if (baseMatches.length > 0) {
    if (!suffix) {
      return baseMatches;
    }
    const pieceMatches = suffix
      ? baseMatches.filter(({ move }) => {
          const expected = PROMOTION_UCI[kindOf(move.type)];
          return suffix === expected || (suffix === "k" && expected === "n");
        })
      : baseMatches;
    if (pieceMatches.length === 1) {
      return pieceMatches;
    }
    if (suffix && pieceMatches.length === 0) {
      return [];
    }
  }
  const coordinate = /^[a-h][1-8][a-h][1-8]([qrbnk])?$/i.exec(withoutSuffix);
  if (coordinate) {
    const fromTo = coordinate[0].slice(0, 4);
    return candidates.filter(({ move }) => `${move.from}${move.to}` === fromTo);
  }
  return [];
}

/** Resolve one text move against the legal moves in `before`. */
export function parseMoveText(
  before: GameState,
  text: unknown,
  format: NotationFormat | "auto" = "auto",
): MoveTextResult {
  if (typeof text !== "string" || text.trim() === "") {
    return { error: "move text must be a non-empty string", code: "bad_command" };
  }
  const legal = legalMoves(before, before.turn);
  const entries = legal.map((move) => ({
    move,
    notation: moveNotation(before, legal, move),
  }));
  const needle = normalizeMoveText(text);
  const matches = entries.filter((entry) =>
    formsFor(entry.move, entry.notation, format).includes(needle),
  );
  if (matches.length === 1) {
    return { move: matches[0].move, notation: matches[0].notation };
  }
  if (matches.length > 1) {
    return { error: `move text "${text}" is ambiguous`, code: "illegal_move" };
  }
  const raw = text.trim().toLowerCase().replace(/\s+/g, "");
  const withoutSuffix = raw
    .replace(/[+#]+$/, "")
    .replace(/(?:e\.p\.?|ep\.?)$/, "")
    .replace(/(?:e\.p\.?|ep\.?)$/, "");
  const promotionShape = /^(?:[a-h][1-8]=?|[a-h]x[a-h][1-8]=?|[a-h][1-8]x?[a-h][1-8]=?)[a-z]+$/i.test(withoutSuffix);
  if (promotionShape) {
    const suffix = /([a-z]+)$/i.exec(withoutSuffix)?.[1].toLowerCase() ?? "";
    if (!/^[qrbnk]$/i.test(suffix)) {
      return { error: `promotion "${text}" needs a piece of q, r, b or n`, code: "bad_promotion" };
    }
  }
  const promotionMatches = promotionInputCandidates(entries, raw, format);
  if (promotionMatches.length === 1) {
    return { move: promotionMatches[0].move, notation: promotionMatches[0].notation };
  }
  if (promotionMatches.length > 1) {
    return { error: `promotion "${text}" needs a piece of q, r, b or n`, code: "bad_promotion" };
  }
  return { error: `move text "${text}" is not a legal move`, code: "illegal_move" };
}
