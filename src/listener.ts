import { Prisma } from "@prisma/client";
import { Router, type Request, type Response } from "express";
import express from "express";

import { prisma } from "./db";
import {
  SQUARES,
  defaultBoard,
  isPieceWire,
  isSquare,
  type BoardRow,
  type Square,
} from "./constants";
import { makeId } from "./ids";
import { buildBoardPayload } from "./board";
import {
  phpInt,
  phpStrLen,
  phpString,
  validatePieceWires,
  validateStageId,
  validateState,
} from "./validate";

/**
 * The board server: the same five `?op=` arms, the same status codes, the same empty
 * bodies, the same `Cache-Control: no-cache`, the same bare-text `op=current` body and the
 * same `op=board` object shape as webchess2's dist/listener.php. The client's relative
 * URLs (`./listener.php?op=…`) work unchanged because this router is mounted at
 * `/listener.php`.
 */
export const listenerRouter = Router();

/**
 * `php://input`'s replacement. `express.json` would be wrong here: it pre-parses the
 * client's own application/json upload into an object (so the `JSON.parse` below would see
 * "[object Object]" and the game's own valid upload would 400) and skips every other
 * Content-Type.
 *
 * The matcher must be this predicate, not the any-type wildcard string: under the wildcard
 * a request carrying no Content-Type header at all, or one present but empty, is SKIPPED and
 * leaves `req.body = {}` - which `String()`s to "[object Object]", fails JSON.parse and
 * answers 400 to a perfectly valid upload. The predicate captures all of them as text.
 */
listenerRouter.use(
  express.text({
    type: () => true, // not `type: "*/*"` - see the note above
    limit: "2mb",
  }),
);

/**
 * `$_GET["x"]` with `@` in front: absent ⇒ "". Express's extended query parser turns a
 * repeated key into an array where PHP simply kept the last value, so the last element is
 * the faithful answer.
 */
function param(req: Request, name: string): string {
  const v = req.query[name];
  if (Array.isArray(v)) {
    return v.length ? String(v[v.length - 1] ?? "") : "";
  }
  return v === undefined ? "" : String(v);
}

/** `http_response_code(N); exit();` - the status, the header and nothing else. Never
 *  sendStatus(), which writes the status text as the body. */
function endWith(res: Response, status: number): void {
  res.set("Cache-Control", "no-cache");
  res.status(status).end();
}

// ---------------------------------------------------------------- upload validation

/** What `$board->property` reads as when `$board` is not an object: nothing. */
function asObject(v: unknown): Record<string, unknown> {
  if (v === null || v === undefined || Array.isArray(v) || typeof v !== "object") {
    return {};
  }
  return v as Record<string, unknown>;
}

/**
 * dist/listener.php 39-55's five legs, in the same order, short-circuited with `||` in the
 * same places. Each leg is only safe because the previous one bounded it.
 *
 * Every leg answers 400 (never 500): on PHP 8.0+ `count()` of a null or scalar is an
 * uncaught Error, so five of these bodies crashed there, but 7.4 answered 400, and 500 is
 * not in the client's vocabulary for this op anyway (`wrUpload` has no `.catch`, so a 500
 * was indistinguishable from a timeout). See A12.
 */
function uploadIsInvalid(body: unknown): boolean {
  const decoded = asObject(body);

  // leg 1: count($board->history) < 1. The Array.isArray guard is load-bearing: PHP's
  // count() of a scalar is a number, while [5 - 1] on a number is undefined, so the next
  // leg would measure "undefined" instead of rejecting.
  const history = decoded.history;
  if (!Array.isArray(history) || history.length < 1) {
    return true;
  }

  // leg 2: strlen() of the LAST ENTRY AS PHP CONVERTED IT, counted in BYTES. That is why
  // {"history":[500000]} was accepted (the digits convert to 6 bytes) while a 6-character
  // non-ASCII id was rejected (12 bytes) - both measured against the shipped PHP on
  // 7.4.33, 8.0.30, 8.1.34 and 8.3.37. A plain `typeof === "string" && length === 6`
  // differs from this in exactly those two measured verdicts (A11).
  const last = phpString(history[history.length - 1]);
  if (phpStrLen(last) !== 6) {
    return true;
  }

  // leg 3: validateStageId, handed the converted string. PHP's str_split(500000) yields the
  // six digit characters; spreading a JS number throws instead.
  if (!validateStageId(last)) {
    return true;
  }

  // leg 4: count($board->state->state) != 8. `state` itself may be anything; PHP's count()
  // of a scalar is 1, and 1 != 8, which is exactly what this reproduces.
  const state = asObject(decoded.state).state;
  if (!Array.isArray(state) || state.length !== 8) {
    return true;
  }

  // leg 5: validateState (its own 8-per-row, 64-cumulative and per-cell tests).
  return !validateState(state);
}

// ---------------------------------------------------------------- move validation

/**
 * move's validation, in dist/listener.php's exact order. `ranks` is compared with PHP's
 * `(int)` cast - a leading-numeric-prefix truncation, which is neither `parseInt` (stops at
 * `e`, so `1e1` would slip through) nor `Number` (refuses `1x`, so it would 400 where PHP
 * answered 204).
 */
function moveIsInvalid(q: {
  to: string;
  type: string;
  from: string;
  from2: string;
  fromStageId: string;
  toStageId: string;
  strRanks: string;
}): boolean {
  return (
    (q.strRanks.length > 0 && phpInt(q.strRanks) !== 1 && phpInt(q.strRanks) !== 2) ||
    q.fromStageId.length !== 6 ||
    q.toStageId.length !== 6 ||
    !validateStageId(q.fromStageId) ||
    !validateStageId(q.toStageId) ||
    (q.from.length > 0 && !isSquare(q.from)) ||
    (q.from2.length > 0 && !isSquare(q.from2)) ||
    (q.to.length > 0 && !isSquare(q.to)) ||
    (q.to.length > 0 && !isPieceWire(q.type)) ||
    (q.to.length < 1 && q.from.length < 1 && q.from2.length < 1)
  );
}

/** A stored detail cell must be one of the two documents mainutil.ts knows how to read. */
function detailPayloadIsValid(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "moved" && key !== "ranks") {
      return false;
    }
  }
  if (typeof obj.moved !== "boolean") {
    return false;
  }
  if (obj.ranks !== undefined && obj.ranks !== 1 && obj.ranks !== 2) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- the dispatch

listenerRouter.use(async (req: Request, res: Response): Promise<void> => {
  const op = param(req, "op");

  switch (op) {
    case "current": {
      try {
        const row = await prisma.board.findFirst({ orderBy: { id: "desc" } });
        res.set("Cache-Control", "no-cache");
        if (!row) {
          // PHP echoed "" here: a 200 with an empty body, not a 404.
          res.type("text/html; charset=UTF-8").status(200).end();
          return;
        }
        // The version id as bare text: no quotes, no JSON wrapper.
        res.type("text/html; charset=UTF-8").send(String(row.stageId ?? ""));
      } catch (e) {
        console.log(`listener current failed: ${(e as Error).message}`);
        endWith(res, 500);
      }
      return;
    }

    case "reset": {
      try {
        await prisma.board.create({ data: defaultBoard(makeId(6)) });
        endWith(res, 204);
      } catch (e) {
        console.log(`listener reset failed: ${(e as Error).message}`);
        endWith(res, 500);
      }
      return;
    }

    case "upload": {
      // A bodyless POST leaves "" here and JSON.parse("") throws: the same 400 PHP produced
      // from json_decode("") being null.
      let decoded: unknown;
      try {
        decoded = JSON.parse(typeof req.body === "string" ? req.body : "");
      } catch {
        endWith(res, 400);
        return;
      }
      if (uploadIsInvalid(decoded)) {
        endWith(res, 400);
        return;
      }
      // Success writes nothing. wrUpload has no call site anywhere in the shipped client
      // (the deployed bundle contains "wrUpload" exactly once - its own method definition),
      // so this endpoint is reproduced, not extended.
      endWith(res, 200);
      return;
    }

    case "move": {
      const q = {
        to: param(req, "to"),
        type: param(req, "type"),
        from: param(req, "from"),
        from2: param(req, "from2"),
        fromStageId: param(req, "fromStageId"),
        toStageId: param(req, "toStageId"),
        strRanks: param(req, "ranks"),
      };
      if (moveIsInvalid(q)) {
        endWith(res, 400);
        return;
      }
      // (strlen($strRanks) == 1) ? (int) $strRanks : -1. The strlen gate comes first, so
      // ?ranks=01 validates ((int)"01" is 1) but yields -1 and stores no ranks key; only
      // "1" and "2" can reach the cast alive, so `ranks > 1` is exactly "ranks=2 was sent".
      const ranks = q.strRanks.length === 1 ? phpInt(q.strRanks) : -1;

      try {
        await appendVersion(q, ranks);
        endWith(res, 204);
      } catch (e) {
        if (e instanceof RejectedMove) {
          // The transaction rolled back, so nothing was staged.
          console.log("listener move: rejected detail payload");
          endWith(res, 400);
          return;
        }
        if (e instanceof EmptyBoard) {
          console.log("listener move: board table empty");
          endWith(res, 503);
          return;
        }
        if (e instanceof StageConflict) {
          endWith(res, 409);
          return;
        }
        throw e;
      }
      return;
    }

    case "board": {
      try {
        const payload = await buildBoardPayload();
        if (!payload) {
          console.log("listener board: board table empty");
          endWith(res, 503);
          return;
        }
        res.set("Cache-Control", "no-cache");
        // The contract is the JSON *values*, not PHP's hand-built string spacing:
        // mainutil.ts reads resp.data.stageId, Object.keys(resp.data.board) and
        // detail[].coords/.detail.
        res.type("text/html; charset=UTF-8").status(200).send(JSON.stringify(payload));
      } catch (e) {
        console.log(`listener board failed: ${(e as Error).message}`);
        endWith(res, 500);
      }
      return;
    }

    default:
      // PHP's switch fell through with no arm matched: 200, empty body, not a 404.
      endWith(res, 200);
      return;
  }
});

// ---------------------------------------------------------------- move's writes

class StageConflict extends Error {}
class EmptyBoard extends Error {}
class RejectedMove extends Error {}

/**
 * Append one version of the board: read the chain head, apply the move, insert the new
 * board row and its detail row.
 *
 * All three statements run inside one interactive Prisma transaction. On SQLite that is
 * `BEGIN IMMEDIATE` - Prisma emits it whether or not the isolation level is named, and
 * `Prisma.TransactionIsolationLevel` has exactly one member, `Serializable` - so what
 * actually serializes writers is that immediate lock plus this process holding a single
 * connection (`connection_limit=1` in DATABASE_URL). PHP ran the same three statements with
 * no transaction at all, which is how two racing moves could both append and fork the
 * version chain. There is no `SELECT … FOR UPDATE` to reach for instead: SQLite does not
 * parse it.
 */
async function appendVersion(
  q: {
    to: string;
    type: string;
    from: string;
    from2: string;
    fromStageId: string;
    toStageId: string;
  },
  ranks: number,
): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      // 1. the chain head. Tagged template literal, since Prisma rejects the untagged form.
      //    (Only stageId is read: Prisma returns `id` as a BigInt.)
      const heads = await tx.$queryRaw<{ stageId: string | null }[]>`
        SELECT stageId FROM board ORDER BY id DESC LIMIT 1
      `;
      if (heads.length === 0) {
        throw new EmptyBoard();
      }
      if (String(heads[0].stageId) !== q.fromStageId) {
        throw new StageConflict();
      }

      // 2. that row's 64 squares. On SQLite the stored value IS the wire value, so there is
      //    no name translation step.
      const headRow = await tx.board.findFirst({ orderBy: { id: "desc" } });
      if (!headRow) {
        throw new EmptyBoard();
      }
      const board = {} as Record<Square, string>;
      for (const s of SQUARES) {
        board[s] = String((headRow as Record<string, unknown>)[s]);
      }

      // 3. apply the move in PHP's order, then guard the vocabulary: Prisma 6.19.3 has no
      //    @@check attribute and SQLite cannot hold the old enum('rook-white',...) type, so
      //    this is the only thing enforcing the 13 names.
      if (q.to) {
        board[q.to as Square] = q.type;
      }
      if (q.from) {
        board[q.from as Square] = "blank";
      }
      if (q.from2) {
        board[q.from2 as Square] = "blank";
      }
      if (!validatePieceWires(Object.values(board))) {
        throw new RejectedMove();
      }
      await tx.board.create({ data: { ...board, stageId: q.toStageId } as BoardRow });

      // 4. the newest detail row for the stage we are moving FROM, keeping the raw stored
      //    JSON text of every non-null column. stageId is plain TEXT here, so this equality
      //    match is what PHP's `WHERE stageId = ?` did.
      const details = new Map<string, string>();
      const detailRow = await tx.boardDetail.findFirst({
        where: { stageId: q.fromStageId },
        orderBy: { id: "desc" },
      });
      if (detailRow) {
        for (const s of SQUARES) {
          const raw = (detailRow as Record<string, unknown>)[s];
          if (raw !== null && raw !== undefined) {
            details.set(s, String(raw));
          }
        }
      }

      // 5. the square this move wrote gains its own detail document.
      if (q.to) {
        const ranksKey = ranks > 1 ? `,"ranks":${ranks}` : "";
        details.set(q.to, `{"moved":true${ranksKey}}`);
      }

      // 6. a captured piece loses its detail: prune every square the NEW board left blank.
      for (const [s, raw] of [...details]) {
        if (board[s as Square] === "blank") {
          void raw;
          details.delete(s);
        }
      }

      // 9 (checked before 7, so a rejected payload stages nothing): every surviving cell must
      //    be a document mainutil.ts can consume. PHP interpolated client-supplied JSON
      //    straight into its SQL; this keeps the columns holding only moved/ranks objects.
      const survivors: Record<string, string> = {};
      for (const [s, raw] of details) {
        if (!detailPayloadIsValid(raw)) {
          throw new RejectedMove();
        }
        survivors[s] = raw;
      }

      // 7. With nothing surviving, stageId is the only column - the shape the 2024 dump's
      //    `INSERT INTO boarddetail (id, stageId) VALUES` rows carry: the other 64 stay NULL.
      await tx.boardDetail.create({ data: { stageId: q.toStageId, ...survivors } });
    },
    // SQLite's only isolation level; naming it states intent, the serialization is the
    // BEGIN IMMEDIATE plus connection_limit=1 described above.
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/**
 * Body-parse failures inside this router - including `limit:"2mb"`'s `entity.too.large`
 * (Express's default handler answers that with a 413 this contract does not know) - answer
 * exactly like a failed validation: 400, empty, with the header.
 */
listenerRouter.use(
  (err: unknown, _req: Request, res: Response, _next: (e?: unknown) => void): void => {
    res.set("Cache-Control", "no-cache");
    const type = (err as { type?: string } | null)?.type;
    if (type !== "entity.too.large") {
      console.log(`listener upload: body parse failed (${String(type ?? (err as Error)?.message)})`);
    }
    void _next;
    res.status(400).end();
  },
);
