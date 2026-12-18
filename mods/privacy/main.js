// Privacy: an eye beside the tab bar that hides names in the other mods, for a screen others can see (a coworking
// space, a call, a talk). Click: names turn into dots, statuses stay. Hold it: names show while held. The shared state
// `privacy` ({ on, at, peek }) carries it; the folders, agent-list and toast-filter mods mask through privacy.js.
// "privacy.toggle" in keys.json flips it from the keyboard.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { nextCommand, setShared, shared, theme } from "herdr";
import { recordFailures } from "./handoff.js";
import { PRIVACY, animatePrivacy } from "./privacy.js";

// Held this long, a press peeks instead of toggling.
const HOLD_MS = 350;

const state = () => shared(PRIVACY) ?? {};
const toggle = () => setShared(PRIVACY, { on: !state().on, at: Date.now(), peek: false });
const peek = (on) => setShared(PRIVACY, { ...state(), at: 0, peek: on });

export default class Privacy extends View {
  init(_props, cx) {
    this.pressed = 0;
    this.peeking = false;
    cx.spawn(async () => {
      for (;;) {
        const c = String(await nextCommand()).split(".").pop();
        if (c === "toggle") toggle();
      }
    });
  }

  // A press held past HOLD_MS while on shows the names until it lets go.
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
    return recordFailures("privacy", () => this.draw(cx));
  }

  draw(cx) {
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
}
