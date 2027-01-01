// The table name the *New table* card hands you.
//
// A name here is a label, not an identity. `src/actors.ts` clamps it to 48
// characters, treats it as free text and lets two tables share one, while the
// codes are what make a table unique. That is exactly why the card may fill it in
// on the visitor's behalf: nothing is being guessed about who they are (their own
// name stays a field they type), and an empty field is how a group chat ends up
// with four tables called "Table".
//
// The shape is an adjective and a place, and nothing else:
//
// - 100 adjectives x 100 places = 10 000 pairings, both lists physical, sensory
//   words only, so no pairing implies a story, a genre or a mood: nothing here
//   says "haunted", "abandoned", "secret" or "bloody", and nothing filters a
//   combination. The odd pairings stay in on purpose ("foggy elevator" next to
//   "snowy bedroom") - a pairing that does not quite make literal sense is what
//   makes a name stick, so the only judgement applied to a pair is that both of
//   its words exist. Each list is numbered 00-99 by its order in this file, which
//   is what makes a pairing nameable from two digits apiece (the code 6695 is
//   adjective #66, `mossy`, plus place #95, `loading dock`) and reproducible from
//   a listing of the two arrays in source order.
// - plain lowercase ASCII words, at most two per slot ("train platform" and
//   "loading dock" are each one place), no apostrophe and no accent: the name is
//   rendered into HTML, into a document title, into a link preview and into an
//   event payload unchanged, and a percent-encoder has nothing to mangle. The
//   longest name this can spell ("cluttered train platform") is 24 characters,
//   well inside the server's 48-character clamp.
// - no random suffix. This build used to append a 4-character tag from the codes'
//   alphabet, to keep a name pasted into a chat pointing at one table - but a name
//   is not a key here. `actors.ts` never looks one up, never deduplicates one, and
//   `docs/protocol.md` documents `tableName` as an optional free-text label, while
//   the codes are the only thing that identifies a table. So the suffix bought a
//   property nothing consumes, and cost every suggested name four characters of
//   noise in a box the player is meant to read aloud.
//
// `suggestName` is stateless: 4 uniform bytes, two indices, nothing remembered. A
// pair that comes round again is not a problem to solve - nothing looks a name up,
// and the codes are what point at a table - so nothing here keeps a used-name list,
// a bag, or a "not the last one again" memory.
//
// Uniformity comes from the draw, not from the list length. A byte holds 256
// values and a list holds 100 entries, so `byte % 100` is not even: it gives 56 of
// the words three hits and the other 44 two. Each index therefore reads TWO bytes
// as one 16-bit value, because 65 536 / 100 leaves every index 655 or 656 hits -
// a worst-case skew of 0.15 % on values the browser's CSPRNG hands out uniform.
// `scripts/check-names.mjs` tallies all 65 536 values per list instead of trusting
// that sentence, and asserts the 100-entry lists the tally rests on.
//
// Nothing else needs the codes' alphabet: the tag that used to end a name was the
// only thing drawn from it, and it is gone.

/** First word(s): how the place feels, looks, sounds, smells and is kept. */
const ADJECTIVES: string[] = [
  // Weather and temperature (20)
  "chilly",
  "windy",
  "drafty",
  "wet",
  "soggy",
  "damp",
  "dry",
  "sunny",
  "shady",
  "foggy",
  "misty",
  "breezy",
  "humid",
  "warm",
  "cool",
  "frosty",
  "snowy",
  "rainy",
  "cloudy",
  "hazy",
  // Light and color (14)
  "bright",
  "dim",
  "shadowy",
  "golden",
  "pale",
  "amber",
  "silver",
  "gray",
  "green",
  "blue",
  "white",
  "yellow",
  "brown",
  "glassy",
  // Sound (14)
  "quiet",
  "hushed",
  "noisy",
  "echoing",
  "humming",
  "buzzing",
  "creaky",
  "squeaky",
  "rattling",
  "rumbling",
  "ticking",
  "dripping",
  "still",
  "calm",
  // Size and shape (14)
  "spacious",
  "cramped",
  "narrow",
  "wide",
  "tall",
  "low",
  "tiny",
  "long",
  "steep",
  "flat",
  "sloping",
  "crooked",
  "round",
  "square",
  // Surface and texture (16)
  "dusty",
  "muddy",
  "sandy",
  "gravelly",
  "mossy",
  "rocky",
  "slippery",
  "sticky",
  "smooth",
  "rough",
  "bumpy",
  "gritty",
  "rusty",
  "worn",
  "polished",
  "chipped",
  // Smell and air (8)
  "musty",
  "fresh",
  "stale",
  "salty",
  "piney",
  "grassy",
  "stuffy",
  "airy",
  // State (14)
  "cozy",
  "tidy",
  "cluttered",
  "plain",
  "bare",
  "empty",
  "crowded",
  "busy",
  "remote",
  "sheltered",
  "exposed",
  "faded",
  "weedy",
  "leafy",
];

/** The place itself: a building, a stretch of ground, or a stop on a route. */
const PLACES: string[] = [
  // Home (20)
  "attic",
  "cupboard",
  "bedroom",
  "pantry",
  "porch",
  "garage",
  "basement",
  "hallway",
  "kitchen",
  "stairwell",
  "balcony",
  "closet",
  "loft",
  "bathroom",
  "laundry room",
  "living room",
  "doorway",
  "driveway",
  "cellar",
  "shed",
  // Outdoors (30)
  "shore",
  "creek",
  "tree",
  "meadow",
  "pasture",
  "orchard",
  "hillside",
  "valley",
  "pond",
  "lake",
  "beach",
  "dune",
  "trail",
  "field",
  "woods",
  "clearing",
  "grove",
  "ridge",
  "quarry",
  "riverbank",
  "marsh",
  "stream",
  "ditch",
  "fence line",
  "campground",
  "hilltop",
  "canyon",
  "island",
  "prairie",
  "thicket",
  // Travel (15)
  "airport",
  "harbor",
  "dock",
  "pier",
  "bridge",
  "crossroads",
  "roadside",
  "parking lot",
  "gas station",
  "bus stop",
  "train platform",
  "depot",
  "tunnel",
  "overpass",
  "rest stop",
  // Town and buildings (35)
  "barn",
  "diner",
  "cafe",
  "bakery",
  "market",
  "laundromat",
  "library",
  "classroom",
  "gym",
  "locker room",
  "office",
  "lobby",
  "elevator",
  "waiting room",
  "post office",
  "hardware store",
  "warehouse",
  "workshop",
  "greenhouse",
  "farmhouse",
  "silo",
  "playground",
  "ballfield",
  "plaza",
  "stadium",
  "theater",
  "chapel",
  "schoolyard",
  "bleachers",
  "truck stop",
  "loading dock",
  "fountain",
  "alley",
  "sidewalk",
  "lighthouse",
];

/** Two bytes, big-endian, reduced onto a 100-entry list: 655 or 656 values each. */
function indexOf(bytes: Uint8Array, at: number): number {
  return (((bytes[at] << 8) | bytes[at + 1]) >>> 0) % ADJECTIVES.length;
}

/**
 * The name the FIRST FOUR bytes spell: adjective from bytes 0..1, place from
 * bytes 2..3. Nothing later in the array is read.
 *
 * Split out from `suggestName` because a rule with no random input in it is a
 * rule a test can pin: the harness feeds known bytes and gets a known name, and
 * walks all 65 536 values of each 16-bit index instead of sampling the generator.
 */
export function suggestNameFrom(bytes: Uint8Array): string {
  const a = ADJECTIVES[indexOf(bytes, 0)];
  const b = PLACES[indexOf(bytes, 2)];
  return `${a} ${b}`;
}

export interface NamePermutation {
  adjective: number;
  place: number;
  name: string;
}

/** The scene filename for one of the 10 000 generated name pairings. */
export function sceneNameFromPermutation(permutation: NamePermutation): string {
  const place = PLACES[permutation.place].replaceAll(" ", "_");
  return `${ADJECTIVES[permutation.adjective]}_${place}.webp`;
}

function permutationAt(adjective: number, place: number): NamePermutation {
  return {
    adjective,
    place,
    name: `${ADJECTIVES[adjective]} ${PLACES[place]}`,
  };
}

/** Recognize exactly the names the generator can spell; other labels are unknown. */
function namePermutationForName(name: string): NamePermutation | null {
  const normalized = name.trim();
  const at = normalized.indexOf(" ");
  if (at <= 0) return null;
  const adjective = ADJECTIVES.indexOf(normalized.slice(0, at));
  const place = PLACES.indexOf(normalized.slice(at + 1));
  if (adjective < 0 || place < 0) return null;
  return permutationAt(adjective, place);
}

/**
 * The scene index selected by a table name. Generated names use their exact
 * adjective/place pairing. Other labels use a low-resolution sum of their
 * characters, reduced to the same 10 000-scene space.
 */
export function sceneIndexForTableName(name: string): number {
  const known = namePermutationForName(name);
  if (known !== null) return known.adjective * 100 + known.place;
  const normalized = name.trim();
  let sum = 0;
  for (let i = 0; i < normalized.length; i++) sum += normalized.charCodeAt(i);
  return sum % 10_000;
}

/** Resolve a table name to one of the 10 000 scene pairings. */
export function namePermutationForTableName(name: string): NamePermutation {
  const index = sceneIndexForTableName(name);
  return permutationAt(Math.floor(index / 100), index % 100);
}

export function namePermutationFrom(bytes: Uint8Array): NamePermutation {
  return permutationAt(indexOf(bytes, 0), indexOf(bytes, 2));
}

/**
 * Four random bytes, with the fallback `newCmdId` in `cmd.ts` carries for the same
 * reason: `crypto.getRandomValues` exists over plain http (unlike `crypto.subtle`)
 * and a browser without even that still gets a name - a table name is a label, so
 * `Math.random` is honest entropy here in a way it would not be for a code.
 */
function drawBytes(): Uint8Array {
  const bytes = new Uint8Array(4);
  // `crypto` and `getRandomValues` are declared by the DOM lib this tree compiles
  // against, and are real over plain http too (unlike `crypto.subtle`).
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  } else {
    crypto.getRandomValues(bytes);
  }
  return bytes;
}

/** A fresh suggestion: two independent 16-bit draws, no state read or written. */
export function suggestName(): string {
  return suggestNameFrom(drawBytes());
}

export function suggestNamePermutation(): NamePermutation {
  return namePermutationFrom(drawBytes());
}

