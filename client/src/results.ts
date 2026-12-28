import { tableOf } from "./types.js";
import type {
  FinishedGame,
  Projection,
  SeriesResult,
  Side,
  StreamEvent,
  TableInfo,
} from "./types.js";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function seat(value: unknown): 0 | 1 | null {
  return value === 0 || value === 1 ? value : null;
}

function gameNo(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function colorForSeat(p: Projection, winnerSeat: 0 | 1 | null): Side | null {
  if (winnerSeat === null || !p.seatColor) {
    return null;
  }
  const color = p.seatColor[winnerSeat];
  return color === "white" || color === "black" ? color : null;
}

function detailFrom(payload: Record<string, unknown>): Record<string, unknown> {
  const detail: Record<string, unknown> = { ...(record(payload.detail) ?? {}) };
  for (const key of [
    "winner",
    "by",
    "flagged",
    "acceptedBy",
    "proposedBy",
    "posKey",
    "count",
    "halfmove",
  ]) {
    if (payload[key] !== undefined) {
      detail[key] = payload[key];
    }
  }
  return detail;
}

/** The game verdict carried by `game.ended`, including fields used by the status line. */
export function resultFromEnd(payload: Record<string, unknown>): SeriesResult {
  return {
    reason: typeof payload.reason === "string" && payload.reason !== "" ? payload.reason : "over",
    winnerSeat: seat(payload.winnerSeat),
    detail: detailFrom(payload),
  };
}

/** The same status vocabulary as the server's `statusText`, for an immediate fold. */
export function statusForResult(p: Projection, result: SeriesResult): string {
  const detail = result.detail ?? {};
  switch (result.reason) {
    case "mate": {
      const winner =
        typeof detail.winner === "string" ? detail.winner : colorForSeat(p, result.winnerSeat) ?? "unknown";
      return `checkmate - ${winner} wins`;
    }
    case "stalemate":
      return "stalemate - draw";
    case "agreement":
      return "draw by agreement";
    case "threefold":
      return "draw by threefold repetition";
    case "fiftyMove":
      return "draw by the fifty-move rule";
    case "resign":
      return `${typeof detail.by === "string" ? detail.by : "a player"} resigns`;
    case "timeout":
      return `${typeof detail.flagged === "string" ? detail.flagged : "a player"} flags on time`;
    case "abandoned":
      return "series claimed by the present seat";
    default:
      return `game over - ${result.reason}`;
  }
}

function headlineFor(t: TableInfo): string {
  const names = t.seatNames;
  const score = t.wins[0] || t.wins[1] ? ` (${t.wins[0]}-${t.wins[1]})` : "";
  if (t.seriesResult) {
    const won = t.seriesResult.winnerSeat;
    const tail = won === null ? "series drawn" : `${names[won] ?? "?"} wins`;
    return `${names[0] ?? "?"} vs ${names[1] ?? "(waiting)"} - ${tail}${score}`;
  }
  if (names.some((name) => name === null)) {
    const format = t.format === "single" ? "one game" : `${t.format} ${t.seriesLen}`;
    return `${names[0] ?? "?"} vs (waiting) - ${format}`;
  }
  return `${names[0] ?? "?"} vs ${names[1] ?? "(waiting)"} - game ${Math.max(1, t.gameNo)}${score}`;
}

function gamesFrom(value: unknown): FinishedGame[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const games: FinishedGame[] = [];
  for (const raw of value) {
    const item = record(raw);
    const number = item ? gameNo(item.gameNo) : null;
    if (!item || number === null) {
      continue;
    }
    games.push({
      gameNo: number,
      reason: typeof item.reason === "string" ? item.reason : "over",
      winnerSeat: seat(item.winnerSeat),
    });
  }
  return games;
}

function winsFrom(value: unknown, fallback: { 0: number; 1: number }): { 0: number; 1: number } {
  const wins = { ...fallback };
  const raw = record(value);
  for (const key of [0, 1] as const) {
    const n = raw?.[key];
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) {
      wins[key] = Math.trunc(n);
    }
  }
  return wins;
}

export function applyGameEnd(p: Projection, payload: Record<string, unknown>): Projection {
  const result = resultFromEnd(payload);
  return {
    ...p,
    result,
    status: statusForResult(p, result),
    legalTargets: [],
    proposals: [],
  };
}

/** A new game invalidates the previous game's verdict and colour mapping. */
export function startGame(p: Projection, payload: Record<string, unknown>): Projection {
  const t = tableOf(p);
  const number = gameNo(payload.gameNo) ?? t.gameNo;
  const rawColors = record(payload.seatColor);
  const colors =
    rawColors &&
    (rawColors[0] === "white" || rawColors[0] === "black") &&
    (rawColors[1] === "white" || rawColors[1] === "black") &&
    rawColors[0] !== rawColors[1]
      ? ({ 0: rawColors[0], 1: rawColors[1] } as { 0: Side; 1: Side })
      : p.seatColor;
  const table = {
    ...t,
    gameNo: number,
    seriesResult: null,
    intermission: false,
    status: "live",
  };
  return {
    ...p,
    result: null,
    status: "",
    legalTargets: [],
    lastMove: null,
    proposals: [],
    ...(colors ? { seatColor: colors } : {}),
    myColor: colors && (p.mySeat === 0 || p.mySeat === 1) ? colors[p.mySeat] : p.myColor,
    table: { ...table, headline: headlineFor(table) },
  };
}

/** Apply the table-side facts that arrive on the table stream. */
export function foldTableEvent(p: Projection, ev: StreamEvent): Projection {
  const payload = ev.payload;
  if (ev.type === "game.started") {
    return startGame(p, payload);
  }
  if (ev.type === "game.ended") {
    const next = applyGameEnd(p, payload);
    const t = tableOf(next);
    const number = gameNo(payload.gameNo) ?? t.gameNo;
    const games = Array.isArray(t.games) ? [...t.games] : [];
    const game: FinishedGame = {
      gameNo: number,
      reason: next.result?.reason ?? "over",
      winnerSeat: next.result?.winnerSeat ?? null,
    };
    const index = games.findIndex((item) => item.gameNo === number);
    const wins = { ...t.wins };
    if (index < 0) {
      games.push(game);
      if (game.winnerSeat === 0 || game.winnerSeat === 1) {
        wins[game.winnerSeat] += 1;
      }
    } else {
      games[index] = game;
    }
    const finished = t.seriesResult !== null || t.status === "finished";
    const table = {
      ...t,
      gameNo: number,
      games,
      wins,
      intermission: !finished,
      status: finished ? "finished" : "intermission",
      seatReady: finished ? t.seatReady : [false, false],
    };
    return { ...next, table: { ...table, headline: headlineFor(table) } };
  }
  if (ev.type === "intermission.started") {
    const t = tableOf(p);
    const table = {
      ...t,
      gameNo: gameNo(payload.gameNo) ?? t.gameNo,
      intermission: true,
      status: "intermission",
      seatReady: [false, false],
    };
    return { ...p, table: { ...table, headline: headlineFor(table) } };
  }
  if (ev.type === "table.finished") {
    const t = tableOf(p);
    const reason =
      typeof payload.reason === "string" && payload.reason !== ""
        ? payload.reason
        : t.seriesResult?.reason ?? "seriesComplete";
    const winnerSeat = payload.winnerSeat === undefined ? t.seriesResult?.winnerSeat ?? null : seat(payload.winnerSeat);
    const table = {
      ...t,
      games: payload.games === undefined ? t.games : gamesFrom(payload.games),
      wins: winsFrom(payload.wins, t.wins),
      seriesResult: { reason, winnerSeat },
      intermission: false,
      status: "finished",
      seatReady: [false, false],
    };
    return { ...p, table: { ...table, headline: headlineFor(table) } };
  }
  if (ev.type === "series.restarted") {
    const t = tableOf(p);
    const table = {
      ...t,
      gameNo: gameNo(payload.fromGameNo) ?? t.gameNo,
      wins: winsFrom(payload.wins, { 0: 0, 1: 0 }),
      seriesResult: null,
      intermission: false,
      status: "live",
    };
    return {
      ...p,
      result: null,
      status: "",
      legalTargets: [],
      lastMove: null,
      proposals: [],
      table: { ...table, headline: headlineFor(table) },
    };
  }
  return p;
}
