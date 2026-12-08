// The pairing between the page, the stylesheet and the bundle that drives them,
// asserted with no build step and no test framework, in the shape of `check-codes.mjs`.
//
// Why this file exists. The image copies `public/` and never compiles `client/`, so
// whatever the source tree CLAIMS is irrelevant to a browser: what ships is the bytes in
// `public/`. Every control on the page is therefore a two-sided claim, and each direction
// fails differently:
//
//   - markup whose handler is missing is a dead button;
//   - a handler whose markup is missing is the same failure from the other side, and it
//     stays invisible until somebody presses the neighbour of the thing that vanished;
//   - a class the stylesheet never defines moves a class list and moves nothing the player
//     can see, which reads as "the feature is broken" while the handler ran;
//   - a rule the shipped bundle stopped writing is that same bug seen from the sheet's
//     side, and it is the failure mode a minifier introduces.
//
// So this file carries no list of ids. It enumerates `public/index.html` and
// `public/css/style.css`, asks the shipped bundle about each one, and reports the pairs
// that do not close - so a new control is gated the moment its markup lands, instead of
// whenever somebody remembers to add it to a hand-kept list. The exemptions are reasoned
// and stated at the assertion they apply to.
//
// Two things are hand-kept, and both are gated here rather than trusted:
//   - `ASKERS`, the names of the helpers that resolve an element by id (assertion 3 checks
//     the list against the source, so a new pass-through helper fails rather than quietly
//     narrowing assertion 2);
//   - the vocabulary `src/constants.ts` owns, which the sprite rules are named after
//     (assertion 6 reads that file, so a piece name added there and not painted fails).
//
// Run order: nothing here owes the tree a build, so it runs on a fresh clone. Bundle-side
// assertions report SKIPPED - not passed, not failed - when webpack has never run, exactly
// as `check-bot.mjs` does; `scripts/verify.sh` §1 is the gate that refuses a tree with no
// shipped bundle.
import { readFileSync, readdirSync } from "node:fs";

const at = (p) => new URL(p, import.meta.url);
const html = readFileSync(at("../../public/index.html"), "utf8");
const css = readFileSync(at("../../public/css/style.css"), "utf8");
const srcFiles = readdirSync(at("../../client/src")).filter((f) => f.endsWith(".ts")).sort();

/** Comments are stripped before anything is scanned, on both sides of the pairing. In the
 *  stylesheet, prose like "drawn from `img/tileset_*.png`" would otherwise be harvested as a
 *  `.png` rule the client is then accused of ignoring; in the client, `show("door")` inside a
 *  prose comment is a sentence about the code, not a call, and would read as a handler asking
 *  for a `#door` the page has no reason to carry. */
const stripComments = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^`'"\\])\/\/.*$/gm, "$1");
const cssClean = stripComments(css);
const srcOf = Object.fromEntries(srcFiles.map((f) => [f, stripComments(readFileSync(at(`../../client/src/${f}`), "utf8"))]));
const constantsSrc = readFileSync(at("../../src/constants.ts"), "utf8");

const bundleName = readdirSync(at("../../public/")).filter((f) => /^main\.[0-9a-f]{8}\.js$/.test(f));
const haveBundle = bundleName.length === 1;
const bundle = haveBundle ? readFileSync(at(`../../public/${bundleName[0]}`), "utf8") : "";

let checks = 0;
let failures = 0;
let skipped = 0;

function ok(name, condition, detail = "") {
  checks++;
  if (!condition) {
    failures++;
    console.log(`FAIL ${name}${detail ? `\n  ${detail.replace(/\n/g, "\n  ")}` : ""}`);
  }
}

/** A bundle-side claim is unproven on an unbuilt tree, not false. */
function bundleOk(name, condition, detail = "") {
  checks++;
  if (!haveBundle) {
    skipped++;
    return;
  }
  ok(name, condition, detail);
}

if (bundleName.length > 1) {
  ok("exactly one bundle is shipped", false, `found ${bundleName.join(", ")}`);
}

// ------------------------------------------------------------- what each side claims

const markupIds = [...new Set([...html.matchAll(/\bid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]))];
const markupClasses = new Set();
for (const m of html.matchAll(/\bclass="([^"]+)"/g)) {
  for (const c of m[1].split(/\s+/)) if (c) markupClasses.add(c);
}
/** The forms, so a submit button can be reached through the form that owns it. */
const forms = [...html.matchAll(/<form\b[^>]*\bid="([A-Za-z0-9_-]+)"/g)].map((m) => ({
  id: m[1],
  from: m.index,
  to: html.indexOf("</form>", m.index),
}));

/** Selector lists only: the text between the previous `}` and the next `{`. Scanning the
 *  whole file would harvest `0.85rem` and `tileset_1024.png` as selectors, because a
 *  declaration's value is also text that sits before a brace. An at-rule header is the tail
 *  of the previous chunk's declaration block and its own selector list is the next chunk's
 *  head, so cutting each chunk at its last `}` is what leaves only selector text in hand. */
const styledClasses = new Set();
const styledIds = new Set();
{
  const parts = cssClean.split("{");
  for (let i = 0; i + 1 < parts.length; i++) {
    const list = parts[i].slice(parts[i].lastIndexOf("}") + 1);
    for (const m of list.matchAll(/([.#])([A-Za-z][A-Za-z0-9_-]*)/g)) {
      (m[1] === "." ? styledClasses : styledIds).add(m[2]);
    }
  }
}

/** The helpers that resolve an element by id. A CALL IS MATCHED WITHOUT A RECEIVER on
 *  purpose: a dotted call is a method of its own class, and `Door.show(which: "door" |
 *  "new")` switches a panel MODE, so reading it as an id ask would report two phantom
 *  controls. Assertion 3 audits the method case from the other side, so nothing slips.
 *  The list is checked against the source there rather than trusted here. */
const ASKERS = ["byId", "mustGet", "getElementById", "setText", "show", "on", "focusField", "visibleButton"];

/** Ids the source asks the page for, mapped to the call that asked. */
const asked = new Map();
/** Class lists the source writes wholesale: `[tokens, file]`. */
const groups = [];
/** Single state tokens toggled on an element: `[token, file]`. */
const tokens = [];
/** Ids the source puts on nodes it builds, so a runtime id is not "missing". */
const built = new Set();
/** Every string the source spells out, in any quoting style, as PIECES: a template literal
 *  is cut at each `${}`, because a class name the client COMPOSES (`pip pip-${color}`) is a
 *  prefix the source names plus a suffix it names. `src/constants.ts` is included because
 *  the board's twelve sprite names are authored once there and reach the sheet through the
 *  wire names the server sends, never as a literal in `client/`. */
const pieces = new Set();
for (const t of [...srcFiles.map((f) => srcOf[f]), constantsSrc]) {
  for (const m of t.matchAll(/["']([^"'\\\n]{2,40})["']/g)) pieces.add(m[1]);
  for (const m of t.matchAll(/`([^`\\]{2,60})`/g)) {
    for (const chunk of m[1].split(/\$\{[^}]*\}/)) if (chunk) pieces.add(chunk);
  }
}

const ASKE_RE = new RegExp(`(?<![.\\w$])((?:${ASKERS.join("|")}))\\(\\s*"([A-Za-z0-9_-]+)"`, "g");
for (const f of srcFiles) {
  const t = srcOf[f];
  for (const m of t.matchAll(ASKE_RE)) {
    if (!asked.has(m[2])) asked.set(m[2], `${m[1]} in ${f}`);
  }
  // `Square.mark("sq-unlit", on)` adds or drops ONE token: a claim about the square's
  // state, so it is held to a rule of its own rather than to a sibling class.
  for (const m of t.matchAll(/\.mark\(\s*"([A-Za-z0-9_-]+)"/g)) tokens.push([m[1], f]);
  for (const m of t.matchAll(/\bclassList\.(?:add|remove|toggle)\(\s*"([A-Za-z0-9_-]+)"/g)) tokens.push([m[1], f]);
  // A class list written wholesale: an assignment, or a `class="…"` on a node the client
  // builds. Each is one group, painted by at least one of its tokens.
  for (const m of t.matchAll(/\bclassName\s*=\s*(?:`([^`]*)`|"([^"]*)")/g)) {
    const toks = (m[1] ?? m[2]).replace(/\$\{[^}]*\}/g, " ").split(/\s+/).filter(Boolean);
    if (toks.length) groups.push([toks, f]);
  }
  for (const m of t.matchAll(/\bclass="([A-Za-z0-9_ -]+)"/g)) {
    const toks = m[1].split(/\s+/).filter(Boolean);
    if (toks.length) groups.push([toks, f]);
  }
  for (const m of t.matchAll(/\.id\s*=\s*"([A-Za-z0-9_-]+)"/g)) built.add(m[1]);
  for (const m of t.matchAll(/\bid:\s*"([A-Za-z0-9_-]+)"/g)) built.add(m[1]);
}

/** Is `c` painted? A hyphen-parent counts: `.lbl-file` is `.lbl` carrying a modifier the
 *  sheet selects by attribute or in context, and demanding a rule per modifier would only
 *  invite a no-op rule written to satisfy a gate. */
const painted = (c) => {
  if (styledClasses.has(c)) return true;
  const parts = c.split("-");
  for (let n = parts.length - 1; n > 1; n--) if (styledClasses.has(parts.slice(0, n).join("-"))) return true;
  return false;
};

/** Is `c` a name anything here can produce? Exact spelling, or a painted parent plus a
 *  suffix the source spells out: `.pip-white` is `pip` with `-white`, and `white` is a
 *  colour word the client carries, so the rule is reachable without being written out. */
const named = (c) => {
  if (markupClasses.has(c) || pieces.has(c)) return true;
  const i = c.lastIndexOf("-");
  if (i <= 0) return false;
  const parent = c.slice(0, i);
  const suffix = c.slice(i + 1);
  return (markupClasses.has(parent) || styledClasses.has(parent) || pieces.has(parent)) && pieces.has(suffix);
};

// ------------------------------------- 1. every id in the page is reached by something

// The minifier is why the authority here is the SHIPPED bundle and not the source list: it
// deletes a control by deciding the code around it was dead, and only the bytes in `public/`
// know whether it did.
//
// EXEMPTION, both reasoned: a `type="submit"` button inside a `<form>` needs no handler of
// its own - the bundle reaches it through the form's `submit` event, and wiring the button as
// well submits twice. And an id the sheet paints on is a layout hook (geometry, not a
// control): `#boardWrap`, `#boardArea`, `#sidePanel` and the board/picker mounts are that, and
// demanding a name for a flexbox ancestor buys a `byId` call that does nothing.
const submitFormOf = (id) => {
  const found = new RegExp(`\\bid="${id}"`).exec(html);
  if (!found) return null;
  const tag = html.slice(html.lastIndexOf("<", found.index), html.indexOf(">", found.index) + 1);
  if (!/<button\b[^>]*\btype="submit"/.test(tag)) return null;
  for (const f of forms) if (found.index > f.from && found.index < f.to) return f.id;
  return null;
};

const unreached = [];
const viaForm = [];
const layoutOnly = [];
const tipFamily = [];
for (const id of markupIds) {
  if (asked.has(id) || built.has(id) || bundle.includes(`"${id}"`)) continue;
  const form = submitFormOf(id);
  if (form && (asked.has(form) || bundle.includes(`"${form}"`))) {
    viaForm.push(`${id}<${form}`);
    continue;
  }
  // The `?` tip family: a tip's button AND its box are reached by one generic
  // walk (`help.ts` wires every `button.helpTip` under the document and the CSS
  // wrap rule opens the box), so neither id is ever named individually in the
  // bundle. The family is proven two-sided: the shipped bundle carries the walk
  // (`button.helpTip`), the sheet carries the hover and pin rules (assertions
  // 4/6 read those), and every tip id on the page sits in a `.tipWrap` with a
  // `.helpTip` child - a tip id outside that shape falls through to this
  // assertion's failure list like any other id.
  const wrapped = new RegExp(`class="tipWrap"[^>]*>[\\s\\S]*?id="${id}"[\\s\\S]*?</span>`).test(html)
    || new RegExp(`id="${id}"[\\s\\S]{0,400}?class="tipBox"`).test(html);
  if (wrapped && bundle.includes("button.helpTip")) {
    tipFamily.push(id);
    continue;
  }
  if (styledIds.has(id) && !asked.has(id)) {
    layoutOnly.push(id);
    continue;
  }
  unreached.push(id);
}
ok(
  "every id in the page is named by the shipped bundle, is a form's submit button, is layout the css owns, or is a `?` tip the generic walk reaches",
  unreached.length === 0,
  [
    `ids nothing reaches: ${unreached.join(", ") || "none"}`,
    `reached through their form: ${viaForm.join(", ") || "none"}`,
    `reached by the tip walk: ${tipFamily.join(", ") || "none"}`,
    `layout hooks the sheet paints: ${layoutOnly.join(", ") || "none"}`,
  ].join("\n"),
);

// ------------------------------------------- 2. no handler asks for a missing control

// The direction the repo has actually been bitten by: `byId` returns null and `show` no-ops,
// both silently, so a control that fell out of the markup keeps every line of its handler and
// loses its body. `display.ts` throws for the one mount the board cannot live without
// (`mustGet`) and ignores a miss everywhere else, so a silent no-op is the shipped behaviour,
// not a fallback someone can lean on.
const deadHandlers = [...asked].filter(([id]) => !markupIds.includes(id) && !built.has(id));
ok(
  "no handler asks for an id the page does not carry",
  deadHandlers.length === 0,
  `${deadHandlers.map(([id, where]) => `#${id} <- ${where}`).join("\n") || "none"}`,
);

// ------------------- 3. ASKERS is the whole set of ways to ask for an id by parameter

// Assertion 2 is only as wide as `ASKERS`. This closes the hole the list opens: a function
// that TAKES an id and resolves it is an asker, whether or not its name is listed. A wrapper
// that is not listed makes assertion 2 stop covering its callers, which is the same failure
// as a missing button except that it is invisible in the source too.
//
// Only the PASS-THROUGH case counts. A function that resolves a literal id it wrote itself
// is already covered by assertion 2 (the literal is scanned where it is written), so listing
// it would be bookkeeping, not a gate.
function bodyOf(text, declStart) {
  const paren = text.indexOf("(", declStart);
  if (paren < 0) return null;
  let depth = 0;
  let close = -1;
  for (let i = paren; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) { close = i; break; }
  }
  if (close < 0) return null;
  const brace = text.indexOf("{", close);
  if (brace < 0) return null;
  depth = 0;
  for (let i = brace; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return { params: text.slice(paren + 1, close), body: text.slice(brace, i) };
  }
  return null;
}

const unlisted = [];
for (const f of srcFiles) {
  const t = srcOf[f];
  for (const m of t.matchAll(/\bfunction\s+([A-Za-z0-9_]+)\s*\(/g)) {
    const name = m[1];
    if (ASKERS.includes(name.replace(/^(?:this\.)/, ""))) continue;
    const parts = bodyOf(t, m.index);
    if (!parts) continue;
    // A parameter the body hands straight to a resolver: that id arrives from the CALL
    // SITE, which is the half assertion 2 cannot see.
    const stringParams = [...parts.params.matchAll(/([A-Za-z0-9_]+)\s*:\s*string/g)].map((p) => p[1]);
    if (stringParams.length === 0) continue;
    const passed = stringParams.some((p) =>
      new RegExp(`\\b(?:${ASKERS.join("|")})\\(\\s*${p}\\b`).test(parts.body),
    );
    if (passed) unlisted.push(`${name} (client/src/${f})`);
  }
}
ok(
  "every helper that takes an id and resolves it is a name the checks above follow",
  unlisted.length === 0,
  `unlisted asker: ${unlisted.join(", ") || "none"} - add it to ASKERS in this file`,
);

// --------------------------------------- 4. a class list claims a rule that paints it

// A class in the page is static text: every token on it is a claim the sheet has to answer,
// and an unstyled markup class is a typo in a page nobody re-renders.
const unstyledMarkup = [...markupClasses].filter((c) => !painted(c));
ok(
  "every class in the page has a rule that paints it",
  unstyledMarkup.length === 0,
  `unstyled markup classes: ${unstyledMarkup.join(", ") || "none"}`,
);

// A class list the client writes is painted by at least one of its tokens; the rest are
// modifiers ON that painted base (`.lbl lbl-file`, `.sprite big promote-choice`, `.dot show`).
// That is the shape the sheet is written in. A group with no painted token at all is a class
// list nothing on the page can see.
const blindGroups = groups.filter(([toks]) => !toks.some(painted));
ok(
  "every class list the client writes is painted by a rule",
  blindGroups.length === 0,
  `unpainted class lists: ${blindGroups.map(([toks, f]) => `"${toks.join(" ")}" <- client/src/${f}`).join("\n") || "none"}`,
);

// ------------------------------- 5. a state token needs its rule AND its writer

// The board's `mark` calls are state switches, so each is held to a rule of its own rather
// than to a sibling: this is exactly the pair of failures `verify.sh` §1 was written for - a
// `show` token that stopped painting hid every legal target, and a fog dim with no rule would
// read a hidden square as an empty one.
const unpaintedTokens = tokens.filter(([tok]) => !painted(tok));
ok(
  "every state token the client toggles has a rule that paints it",
  unpaintedTokens.length === 0,
  `no rule for: ${unpaintedTokens.map(([tok, f]) => `.${tok} <- client/src/${f}`).join("\n") || "none"}
  a toggle whose token no rule paints moves a class list and moves nothing on screen`,
);

bundleOk(
  "the shipped bundle still writes every state token the sheet paints a state with",
  tokens.every(([tok]) => bundle.includes(tok)),
  `rules nothing writes any more: ${[...new Set(tokens.filter(([tok]) => !bundle.includes(tok)).map(([tok]) => `.${tok}`))].join(", ") || "none"}`,
);

// --------- 6. the sheet paints nothing nothing names, and names nothing it cannot produce

// A rule nothing reaches is a selector with nothing to select: the other half of the same
// drift, seen from the stylesheet, and the half that survives a client rewrite as dead
// weight. Names produced at runtime count, via `named` above.
bundleOk(
  "the stylesheet paints nothing the page and the client both ignore",
  [...styledClasses].every((c) => named(c) || bundle.includes(c)),
  `orphan rules: ${[...styledClasses].filter((c) => !named(c) && !bundle.includes(c)).map((c) => `.${c}`).join(", ") || "none"}`,
);

// The twelve sprite rules and `.blank` are painted by the wire names `src/constants.ts`
// owns, so a piece added there without a rule (or a rule kept after the piece went away) is
// a tileset bug this file can see without running the board.
const wireNames = [...constantsSrc.matchAll(/'([a-z]+-(?:white|black))'/g)].map((m) => m[1]);
ok(
  "every piece name the board vocabulary spells has a sprite rule",
  wireNames.length > 0 && wireNames.every((n) => styledClasses.has(n)),
  `no sprite rule for: ${wireNames.filter((n) => !styledClasses.has(n)).join(", ") || "none"}`,
);

console.log(
  `\n${checks} checks, ${failures} failures` +
    (skipped ? `, ${skipped} bundle-side checks skipped (webpack has not run on this tree)` : ` (bundle ${bundleName[0]})`),
);
process.exit(failures === 0 ? 0 : 1);
