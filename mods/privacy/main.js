// Privacy: an eye beside the tab bar that hides names in the other mods, for a screen others can see (a coworking
//  space, a call, a talk). Click: names turn into dots, statuses stay. Hold it: names show while held. The shared
//  state `privacy` ({ on, at, peek, back }) carries it; every mod drawing names masks through `privacy.js`, copied in
//  from `shared/`. `privacy.toggle` (cmd-shift-h in keys.json) flips it from the keyboard.
//
// The terminal shows what it shows, so while on, the stack holding the layout's `privacy-cover` block shows that block
//  (this mod with `cover`: what is hidden, and the agents' statuses) in place of the terminal. That stack wraps the
//  terminal's own: Herdr brings the focused terminal's block back in its nearest stack, so a cover beside it would
//  last a moment. Nothing stops: the terminals and agents run on, and off brings back what the stack showed before.
//
// Herdr swaps a stack's child at once and draws the terminal itself, so the swap can't fade. So it happens under a
//  crossfade: a shot of the window (`herdr-app shot`) shown over everything in a frameless overlay window, which fades
//  out once the stacks have swapped beneath it. Herdr loads images only from its own folder, so the shot is a hidden
//  file in this mod's folder, readable by this user only, and removed when the fade ends.

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, closeOverlay, exec, layout, nextCommand, openOverlay, props, run, setShared, theme } from "herdr";
import { PRIVACY, animatePrivacy, ease, privacy } from "./privacy.js";

/** @typedef {{ id?: string, type?: string, active?: string, children?: LayoutNode[] }} LayoutNode */
// Herdr's `theme()` names every color as a plain string; each one is a `#rrggbb` or `#rrggbbaa` value.
/** @typedef {Record<string, import("gpui-kit").Color>} Theme */
/** @typedef {import("gpui-kit").Context} Context */

// Held this long, a press peeks instead of toggling.
export const HOLD_MS = 350;
// The terminal's stand-in.
export const COVER = "privacy-cover";
// The crossfade: the shot holds this long at full strength (it may still be loading) before the stacks swap under
//  it, then fades over FADE_MS; the names scramble from the moment the shot is taken.
export const HOLD_SHOT_MS = 80;
export const FADE_MS = 480;
// The shot, as a path under the app's folder (where image() reads from): a new hidden file each time, readable by this
//  user only (umask 077), removed after the fade. $1 is the app's folder.
export const SHOT = 'umask 077 && f=$(mktemp "$1/mods/privacy/.shot-XXXXXX") && mv "$f" "$f.png" && herdr-app shot "$f.png" >/dev/null && echo "${f#"$1/"}.png"';
// Shots left behind (a quit mid-fade) go on the next start.
export const SWEEP = 'rm -f "$1"/mods/privacy/.shot-*';
/** @type {[string, string][]} */
const COUNTED = [["blocked", "need you"], ["working", "working"], ["done", "done"], ["idle", "idle"]];

// The layout's stack that holds `child`, as the live layout has it: { id, active, first }, or null without one.
/**
 * @param {string} child
 * @returns {{ id: string, active: string | undefined, first: string | undefined } | null}
 */
export function stackOf(child) {
  /**
   * @param {LayoutNode | undefined} node
   * @returns {{ id: string, active: string | undefined, first: string | undefined } | null}
   */
  const walk = (node) => {
    if (!node || typeof node !== "object") return null;
    const kids = Array.isArray(node.children) ? node.children : [];
    if (node.type === "stack" && kids.some((c) => c?.id === child)) {
      return { id: node.id ?? "", active: node.active ?? kids[0]?.id, first: kids.find((c) => c?.id !== child)?.id };
    }
    for (const c of kids) {
      const found = walk(c);
      if (found) return found;
    }
    return null;
  };
  return walk(/** @type {LayoutNode | undefined} */ (layout()));
}

// Shows the cover (`hide`), or what its stack showed before.
/** @param {boolean} hide */
function cover(hide) {
  const stack = stackOf(COVER);
  if (!stack) return;
  if (hide && stack.active !== COVER) setShared(PRIVACY, { ...privacy(), back: stack.active });
  run("layout.select", { stack: stack.id, child: hide ? COVER : privacy().back ?? stack.first });
}

// Swaps the cover in (`hide`) or out under a crossfade: a shot of the window over everything, fading out once the
//  stacks have swapped beneath it. `start()` runs once the shot is taken, so the shot holds the window as it was; the
//  names start scrambling then too, in the same moment as the fade. Without a shot (the CLI missing, a failure) the
//  swap just happens.
let switching = false;
/**
 * @param {boolean} hide
 * @param {Context} cx
 * @param {() => void} start
 */
async function crossfade(hide, cx, start) {
  const r = await exec("sh", ["-c", SHOT, "sh", appHome()], { timeout: 5000 }).catch(() => null);
  const path = r?.code === 0 ? r.stdout.trim() : "";
  start();
  if (!path) { cover(hide); switching = false; return; }
  openOverlay({ mod: "privacy", kind: "window", frame: "none", at: { x: 0, y: 0 }, width: 1, height: 1, props: { shot: path, at: Date.now() } });
  cx.timer.after(HOLD_SHOT_MS, () => { cover(hide); switching = false; });
}

// One step either way: the click takes the shot at once, then the names scramble (into dots, or back into letters)
//  while the terminal crossfades to the cover or back. A click during a switch is ignored.
/** @param {Context} cx */
function toggle(cx) {
  if (switching) return;
  const on = !privacy().on;
  const start = () => setShared(PRIVACY, { ...privacy(), on, at: Date.now(), peek: false });
  switching = true;
  cx.spawn(async (/** @type {Context} */ cx) => crossfade(on, cx, start));
}

/** @param {boolean} on */
function peek(on) {
  setShared(PRIVACY, { ...privacy(), at: 0, peek: on });
  cover(!on);
}

export default class Privacy extends View {
  /**
   * @param {unknown} _props
   * @param {Context} cx
   */
  init(_props, cx) {
    this.pressed = 0;
    this.peeking = false;
    const p = props() ?? {};
    if (p.shot) return this.fadeShot(cx);
    if (p.cover) return;
    if (!checking()) exec("sh", ["-c", SWEEP, "sh", appHome()]).catch(() => null);
    // On after a restart: the layout may have come back without the cover.
    if (privacy().on && !privacy().peek && stackOf(COVER)?.active !== COVER) cover(true);
    cx.spawn(async (/** @type {Context} */ cx) => {
      for (;;) {
        if (await nextCommand() === "toggle") toggle(cx);
        cx.notify();
      }
    });
  }

  // A press held past HOLD_MS while on shows the names and the terminal until it lets go.
  /** @param {Context} cx */
  press(cx) {
    const at = (this.pressed = Date.now());
    if (!privacy().on) return;
    cx.timer.after(HOLD_MS, () => {
      if (this.pressed !== at) return;
      this.peeking = true;
      peek(true);
    });
  }

  /** @param {Context} cx */
  release(cx) {
    if (!this.pressed) return;
    this.pressed = 0;
    if (this.peeking) {
      this.peeking = false;
      peek(false);
    } else toggle(cx);
  }

  /** @param {Context} cx */
  render(cx) {
    const p = props() ?? {};
    return p.shot ? this.shot() : p.cover ? this.cover() : this.eye(cx);
  }

  /** @param {Context} cx */
  eye(cx) {
    animatePrivacy(this, cx);
    const t = /** @type {Theme} */ (theme());
    const on = Boolean(privacy().on);
    const label = on ? "Show names (hold to peek)" : "Hide names";
    // Right of the tab bar's last button, 4px after it as its buttons are, and 8px from the window's edge.
    return h_flex()
      .size_full()
      .items_center()
      .pr(8)
      .bg(t.chrome)
      .child(div()
        .id("privacy-eye")
        .size(26)
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .cursor_pointer()
        .role("switch")
        .accessibility_label(label)
        .tooltip(label)
        .text_color(on ? t.accent : t.dim)
        .when(on, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover).text_color(on ? t.accent : t.foreground))
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.press(cx); })
        .on_mouse_up("left", (_e, cx) => this.release(cx))
        .on_hover((over, cx) => { if (!over) this.release(cx); })
        .child(svg(`mods/privacy/${on ? "eye-off" : "eye"}.svg`).size(15)));
  }

  // The crossfade's overlay: the shot at full strength for HOLD_SHOT_MS, then fading out over FADE_MS; then it closes
  //  itself and removes the shot.
  /** @param {Context} cx */
  fadeShot(cx) {
    const { shot, at, overlay } = props();
    /** @param {Context} cx */
    const tick = (cx) => {
      cx.notify();
      if (Date.now() - at < HOLD_SHOT_MS + FADE_MS) return void cx.timer.after(16, tick);
      closeOverlay(overlay);
      exec("rm", ["-f", `${appHome()}/${shot}`]).catch(() => null);
    };
    cx.timer.after(16, tick);
  }

  shot() {
    const { shot, at } = props();
    const fade = Math.min(1, Math.max(0, (Date.now() - at - HOLD_SHOT_MS) / FADE_MS));
    return div().id("privacy-shot").size_full().opacity(1 - ease(fade)).child(image(shot).size_full());
  }

  // In the terminal's place: that it is hidden, how to bring it back, and how the agents are doing.
  cover() {
    const t = /** @type {Theme} */ (theme());
    const all = agents();
    const counts = COUNTED.map(([status, word]) => /** @type {[string, string, number]} */ ([status, word, all.filter((a) => a.status === status).length])).filter(([, , n]) => n > 0);
    const card = v_flex()
      .size_full()
      .items_center()
      .justify_center()
      .gap(14)
      .text_color(t.muted)
      .child(h_flex().size(64).items_center().justify_center().rounded_full().bg(t.raised).text_color(t.accent)
        .child(svg("mods/privacy/eye-off.svg").size(28)))
      .child(div().text_size(17).font_semibold().text_color(t.foreground).child("Privacy mode"))
      .child(div().max_w(380).text_center().text_size(13).child("The terminal and the names are hidden. Agents keep working, and their statuses stay in the sidebar."))
      .when(counts.length > 0, (el) => el.child(h_flex().pt(6).gap(16).text_size(12.5)
        .children(counts.map(([status, word, n]) => h_flex().id(`privacy-count-${status}`).gap(6).items_center()
          .child(div().size(7).rounded_full().bg(t[status] ?? t.dim))
          .child(div().text_color(t.foreground).child(String(n)))
          .child(div().child(word))))))
      .child(h_flex().pt(10).gap(10).items_center()
        .child(div().id("privacy-show").px(12).py(6).rounded(6).bg(t.raised).text_size(12.5).text_color(t.foreground).cursor_pointer()
          .hover((s) => s.bg(t.hover)).role("button").accessibility_label("Show everything")
          .on_click((_e, cx) => toggle(cx)).child("Show everything"))
        .child(div().text_size(12).text_color(t.dim).child("or hold the eye to peek · ⌘⇧H")));
    return div().id("privacy-cover").relative().size_full().bg(t.background).text_color(t.muted).child(card);
  }
}
