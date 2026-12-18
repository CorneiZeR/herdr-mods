// Privacy mode: the eye of the privacy mod sets the shared state `privacy` ({ on, at, peek }), and every mod that
// draws names runs them through mask(): while on, a name reads as dots, a run of them as long as a hash of the name
// says (4 to 10), so neither its letters nor its length give it away. Statuses, colors, counts and times stay.
// Turning it on or off scrambles the names for ANIMATE_MS, left to right, into their new form.
// The same file is in every mod that masks; `just lint` fails when the copies differ.
import { shared } from "herdr";

export const PRIVACY = "privacy";
export const ANIMATE_MS = 500;
const FRAME_MS = 40;
const GLYPHS = "▖▗▘▙▚▛▜▝▞▟░▒▓";

const state = () => shared(PRIVACY) ?? {};
const hash = (text) => {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return h >>> 0;
};
const dots = (text) => "•".repeat(4 + (hash(text) % 7));

// True while names are hidden: on, and not peeked at (the eye held down).
export function hidden() {
  const s = state();
  return Boolean(s.on) && !s.peek;
}

// How far into the scramble a toggle is, 0 to 1, or null when it is over.
function scramble() {
  const s = state();
  if (s.peek || !s.at) return null;
  const since = Date.now() - s.at;
  return since >= 0 && since < ANIMATE_MS ? since / ANIMATE_MS : null;
}

// A name as privacy mode shows it. Anything not a non-empty string passes through.
export function mask(text) {
  if (typeof text !== "string" || !text) return text;
  const p = scramble();
  if (p === null) return hidden() ? dots(text) : text;
  // Each place settles into its new form once the sweep passes it; until then it flickers.
  const target = state().on ? dots(text) : text;
  const frame = Math.floor((Date.now() - state().at) / FRAME_MS);
  const seed = hash(text);
  return [...target].map((c, i, all) => (c === " " || i / all.length < p ? c : GLYPHS[(seed + i * 7 + frame) % GLYPHS.length])).join("");
}

// A name's first letter for an avatar tile; hidden, a dot.
export const maskInitial = (letter) => (hidden() || scramble() !== null ? "•" : letter);

// Called from a view's render: while a scramble runs, render again in a frame.
export function animatePrivacy(view, cx) {
  if (scramble() === null || view.privacyFrame || !cx?.timer) return;
  view.privacyFrame = true;
  cx.timer.after(FRAME_MS, (cx) => { view.privacyFrame = false; cx.notify(); });
}
