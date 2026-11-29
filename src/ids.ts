import { randomInt } from "node:crypto";

import { VALID_ID_CHARS } from "./constants";

/**
 * Port of util.php makeId. The CSPRNG equivalent of PHP's `random_int`: the *client*
 * guesses version ids, so the server's must be unpredictable, and there is no
 * Math.random path here.
 */
export function makeId(desiredLen: number): string {
  if (desiredLen < 1) {
    throw new RangeError("Length must be a positive integer");
  }
  const max = VALID_ID_CHARS.length;
  let id = "";
  for (let i = 0; i < desiredLen; i++) {
    id += VALID_ID_CHARS[randomInt(0, max)];
  }
  return id;
}
