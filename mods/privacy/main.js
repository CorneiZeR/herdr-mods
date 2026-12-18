// Privacy: an eye beside the tab bar that hides names in the other mods, for a screen others can see (a coworking
// space, a call, a talk). Click: names turn into dots, statuses stay. Hold it: names show while held. The shared state
// `privacy` ({ on, at, peek, back }) carries it; the folders, agent-list and toast-filter mods mask through privacy.js.
// "privacy.toggle" in keys.json flips it from the keyboard.
//
// The terminal shows what it shows, so while on, the stack holding the layout's `privacy-cover` block shows that block
// (this mod with `cover`: what is hidden, and the agents' statuses) in place of the terminal, and the tab bar (`tabs`)
// hides. Nothing stops: the terminals and agents run on, and off brings back the child the stack showed before.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, layout, nextCommand, props, run, setShared, shared, theme } from "herdr";
import { recordFailures } from "./handoff.js";
import { PRIVACY, animatePrivacy } from "./privacy.js";

// Held this long, a press peeks instead of toggling.
const HOLD_MS = 350;
const COVER = "privacy-cover";
const TABS = "tabs";
const COUNTED = [["blocked", "need you"], ["working", "working"], ["done", "done"], ["idle", "idle"]];

const state = () => shared(PRIVACY) ?? {};

// The layout's stack that holds the cover, as the live layout has it: { id, active }, or null without one.
function coverStack() {
  const walk = (node) => {
    if (!node || typeof node !== "object") return null;
    const kids = Array.isArray(node.children) ? node.children : [];
    if (node.type === "stack" && kids.some((c) => c?.id === COVER)) return { id: node.id, active: node.active ?? kids[0]?.id };
    for (const c of kids) {
      const found = walk(c);
      if (found) return found;
    }
    return null;
  };
  return walk(layout());
}

const hasNode = (id) => JSON.stringify(layout() ?? {}).includes(`"id":"${id}"`);

// Shows the cover over the terminal (`hide`), or what the stack showed before.
function cover(hide) {
  const stack = coverStack();
  if (stack) {
    if (hide && stack.active !== COVER) setShared(PRIVACY, { ...state(), back: stack.active });
    run("layout.select", { stack: stack.id, child: hide ? COVER : state().back ?? "main" });
  }
  if (hasNode(TABS)) run(hide ? "layout.hide" : "layout.show", { id: TABS });
}

function toggle() {
  const on = !state().on;
  setShared(PRIVACY, { ...state(), on, at: Date.now(), peek: false });
  cover(on);
}

function peek(on) {
  setShared(PRIVACY, { ...state(), at: 0, peek: on });
  cover(!on);
}

export default class Privacy extends View {
  init(_props, cx) {
    this.pressed = 0;
    this.peeking = false;
    if (props()?.cover) return;
    // On after a restart: the layout may have come back without the cover.
    if (state().on && coverStack()?.active !== COVER) cover(true);
    cx.spawn(async () => {
      for (;;) {
        const c = String(await nextCommand()).split(".").pop();
        if (c === "toggle") toggle();
      }
    });
  }

  // A press held past HOLD_MS while on shows the names and the terminal until it lets go.
  press(cx) {
    const at = (this.pressed = Date.now());
    if (!state().on) return;
    cx.timer.after(HOLD_MS, () => {
      if (this.pressed !== at) return;
      this.peeking = true;
      peek(true);
    });
  }

  release() {
    if (!this.pressed) return;
    this.pressed = 0;
    if (this.peeking) {
      this.peeking = false;
      peek(false);
    } else toggle();
  }

  render(cx) {
    return recordFailures("privacy", () => (props()?.cover ? this.cover() : this.eye(cx)));
  }

  eye(cx) {
    animatePrivacy(this, cx);
    const t = theme();
    const on = Boolean(state().on);
    const label = on ? "Show names (hold to peek)" : "Hide names";
    return h_flex()
      .size_full()
      .items_center()
      .justify_center()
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
        .on_mouse_down("left", (_e, cx) => this.press(cx))
        .on_mouse_up("left", () => this.release())
        .on_hover((over) => { if (!over) this.release(); })
        .child(svg(`mods/privacy/${on ? "eye-off" : "eye"}.svg`).size(15)));
  }

  // In the terminal's place: that it is hidden, how to bring it back, and how the agents are doing.
  cover() {
    const t = theme();
    const all = agents();
    const counts = COUNTED.map(([status, word]) => [status, word, all.filter((a) => a.status === status).length]).filter(([, , n]) => n > 0);
    return v_flex()
      .id("privacy-cover")
      .size_full()
      .items_center()
      .justify_center()
      .gap(14)
      .bg(t.background)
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
          .on_click(() => toggle()).child("Show everything"))
        .child(div().text_size(12).text_color(t.dim).child("or hold the eye to peek · ⌘⇧H")));
  }
}
