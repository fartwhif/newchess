// The table name the *New table* card hands you.
//
// A name here is a label, not an identity. `src/actors.ts` clamps it to 48
// characters, treats it as free text and lets two tables share one, while the
// codes are what make a table unique. That is exactly why the card may fill it in
// on the visitor's behalf: nothing is being guessed about who they are (their own
// name stays a field they type), and an empty field is how a group chat ends up
// with four tables called "Table".
//
// The shape is an adjective, a place, and a 4-character tag:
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
//   longest name this can spell ("cluttered train platform XXXX") is 29
//   characters, well inside the server's 48-character clamp.
// - the tag because 10 000 pairings alone cannot keep a name you pasted into a
//   chat pointing at one table. It uses the codes' own alphabet (`codes.ts`: no
//   `I L O U`), so the tag in a table name can be read aloud over the same channel
//   that would be reading out a code.
//
// Nothing is stored and nothing is remembered between draws: no used-name list,
// no bag, no "not the last one again". The tag is what makes a name unique, so a
// pair that happens to come round again costs nothing, and a suggestion is then a
// pure draw - 8 uniform bytes, two indices, one tag - minted per visit to the card
// and dropped the moment the visitor types over it.
//
// Uniformity comes from the draw, not from the list length. A byte holds 256
// values and a list holds 100 entries, so `byte % 100` is not even: it gives 56 of
// the words three hits and the other 44 two. Each index therefore reads TWO bytes
// as one 16-bit value, because 65 536 / 100 leaves every index 655 or 656 hits -
// a worst-case skew of 0.15 % on values the browser's CSPRNG hands out uniform.
// `scripts/check-names.mjs` tallies all 65 536 values per list instead of trusting
// that sentence, and asserts the 100-entry lists the tally rests on.

/**
 * The codes' alphabet, spelled again rather than imported from `codes.js`.
 *
 * `scripts/check-names.mjs` loads this module straight out of `src/` - Node
 * strips the types and runs it, which is what lets `npm run check:names` pass on
 * a tree webpack has never built - and Node resolves a specifier by its exact
 * name: `./codes.js` has no `.js` sibling in `src/`, so an import of it is a
 * module-not-found, and `./codes.ts` is what `tsc` refuses (TS2691). The shipped
 * bundle resolves the import fine, so the only way to keep the check build-free
 * is to not need the other module at all. `check-names.mjs` therefore asserts
 * this spelling equals `codes.ts`'s exported `ALPHABET`, which is what keeps the
 * copy honest; nothing else in this file depends on it.
 */
export const TAG_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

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

/** One symbol per byte, so 32 must divide 256 for the tag to be uniform. */
function tagOf(bytes: Uint8Array): string {
  let tag = "";
  for (let i = 0; i < 4; i++) {
    tag += TAG_ALPHABET[bytes[4 + i] % TAG_ALPHABET.length];
  }
  return tag;
}

/** Two bytes, big-endian, reduced onto a 100-entry list: 655 or 656 values each. */
function indexOf(bytes: Uint8Array, at: number): number {
  return (((bytes[at] << 8) | bytes[at + 1]) >>> 0) % ADJECTIVES.length;
}

/**
 * The name those eight bytes spell: adjective from bytes 0..1, place from bytes
 * 2..3, tag from bytes 4..7.
 *
 * Split out from `suggestName` because a rule with no random input in it is a
 * rule a test can pin: the harness feeds known bytes and gets a known name, and
 * walks all 65 536 values of each 16-bit index instead of sampling the generator.
 */
export function suggestNameFrom(bytes: Uint8Array): string {
  const a = ADJECTIVES[indexOf(bytes, 0)];
  const b = PLACES[indexOf(bytes, 2)];
  return `${a} ${b} ${tagOf(bytes)}`;
}

/**
 * A fresh suggestion: 8 random bytes, nothing else. No used-name state is read or
 * written, because the tag - not the pair - is what makes the name point at one
 * table.
 *
 * The fallback is the one `newCmdId` in `cmd.ts` carries for the same reason:
 * `crypto.getRandomValues` exists over plain http (unlike `crypto.subtle`), and a
 * browser without even that still gets a name - a table name is a label, so
 * `Math.random` is honest entropy here in a way it would not be for a code.
 */
export function suggestName(): string {
  const bytes = new Uint8Array(8);
  // `crypto` and `getRandomValues` are declared by the DOM lib this tree compiles
  // against, and are real over plain http too (unlike `crypto.subtle`); the guard
  // is the same one `newCmdId` in `cmd.ts` carries for a browser without them.
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  } else {
    crypto.getRandomValues(bytes);
  }
  return suggestNameFrom(bytes);
}
