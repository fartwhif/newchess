import { chessModule } from "../chess/module.js";
import { registerModule } from "./index.js";

/**
 * The composition-root registration for the one game M1 ships.
 *
 * It is a separate leaf rather than a side effect inside `games/index.ts`
 * because `chess/module.ts` imports `games/index.ts` (for `moduleError` and the
 * contract types): a top-level `require` in either direction makes one of the
 * two modules observe the other half-initialized, and the exact failure depends
 * on which file the process loaded first. A leaf has no cycle: it is the only
 * file that needs both, and nothing imports it except the entry point and the
 * tests.
 *
 * Import it anywhere a process must be able to *play* a game (src/server.ts,
 * test/*.test.js). `games/index.ts` alone is the registry with nothing in it,
 * which is what makes "no game module named chess" the loud answer when this
 * import was forgotten.
 */
registerModule(chessModule);

export { chessModule };
