// Privacy: an eye beside the tab bar that hides names in the other mods, for a screen others can see (a coworking
// space, a call, a talk). Click: names turn into dots, statuses stay. Hold it: names show while held. The shared state
// `privacy` ({ on, at, peek, back }) carries it; the folders, agent-list and toast-filter mods mask through privacy.js.
// "privacy.toggle" in keys.json flips it from the keyboard.
//
// The terminal shows what it shows, so while on, the stack holding the layout's `privacy-cover` block shows that block
// (this mod with `cover`: what is hidden, and the agents' statuses) in place of the terminal, and the stack holding
// `privacy-tabs` shows that one (this mod with `tabs`: the same tabs, their names masked) in place of the tab bar.
// The cover's stack wraps the terminal's own: Herdr brings the focused terminal's block back in its nearest stack,
// so a cover beside it would last a moment. Nothing stops: the terminals and agents run on, and off brings back what
// each stack showed before.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, layout, nextCommand, panes, props, run, setShared, shared, spaces, theme } from "herdr";
import { recordFailures } from "./handoff.js";
import { ANIMATE_MS, PRIVACY, animatePrivacy, coverOpacity, mask } from "./privacy.js";
import { namer } from "./name.js";

// Held this long, a press peeks instead of toggling.
const HOLD_MS = 350;
// Each stack's stand-in, and what it shows otherwise when the layout says nothing.
const STANDINS = [["privacy-cover", "back"], ["privacy-tabs", "backTabs"]];
const COVER = "privacy-cover";
const COUNTED = [["blocked", "need you"], ["working", "working"], ["done", "done"], ["idle", "idle"]];

const state = () => shared(PRIVACY) ?? {};

// The layout's stack that holds `child`, as the live layout has it: { id, active, first }, or null without one.
function stackOf(child) {
  const walk = (node) => {
    if (!node || typeof node !== "object") return null;
    const kids = Array.isArray(node.children) ? node.children : [];
    if (node.type === "stack" && kids.some((c) => c?.id === child)) {
      return { id: node.id, active: node.active ?? kids[0]?.id, first: kids.find((c) => c?.id !== child)?.id };
    }
    for (const c of kids) {
      const found = walk(c);
      if (found) return found;
    }
    return null;
  };
  return walk(layout());
}

// Shows the stand-ins (`hide`), or what their stacks showed before.
function cover(hide) {
  for (const [child, key] of STANDINS) {
    const stack = stackOf(child);
    if (!stack) continue;
    if (hide && stack.active !== child) setShared(PRIVACY, { ...state(), [key]: stack.active });
    run("layout.select", { stack: stack.id, child: hide ? child : state()[key] ?? stack.first });
  }
}

// On: the stand-ins show at once and the names scramble in them. Off: they stay while the names scramble back,
// then the real tab bar and terminal return.
function toggle(cx) {
  const on = !state().on, at = Date.now();
  setShared(PRIVACY, { ...state(), on, at, peek: false });
  if (on) return cover(true);
  if (!cx?.timer) return cover(false);
  cx.timer.after(ANIMATE_MS, () => { if (!state().on && state().at === at) cover(false); });
}

function peek(on) {
  setShared(PRIVACY, { ...state(), at: 0, peek: on });
  cover(!on);
}

export default class Privacy extends View {
  init(_props, cx) {
    this.pressed = 0;
    this.peeking = false;
    if (props()?.cover || props()?.tabs) return;
    // On after a restart: the layout may have come back without the cover.
    if (state().on && stackOf(COVER)?.active !== COVER) cover(true);
    cx.spawn(async (cx) => {
      for (;;) {
        const c = String(await nextCommand()).split(".").pop();
        if (c === "toggle") toggle(cx);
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

  release(cx) {
    if (!this.pressed) return;
    this.pressed = 0;
    if (this.peeking) {
      this.peeking = false;
      peek(false);
    } else toggle(cx);
  }

  render(cx) {
    return recordFailures("privacy", () => (props()?.cover ? this.cover(cx) : props()?.tabs ? this.tabs(cx) : this.eye(cx)));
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
        .on_mouse_up("left", (_e, cx) => this.release(cx))
        .on_hover((over, cx) => { if (!over) this.release(cx); })
        .child(svg(`mods/privacy/${on ? "eye-off" : "eye"}.svg`).size(15)));
  }

  // In the tab bar's place: the shown space's tabs, each name masked, its status and the active one kept.
  tabs(cx) {
    animatePrivacy(this, cx);
    const t = theme();
    const space = spaces().find((s) => s.active);
    const shown = (space?.tabs ?? []).filter((tab) => !tab.settled || tab.active);
    // As t3-tabs names a tab: its name if someone named it, else its lead pane, the agent in it or its first pane.
    const name = namer(), all = agents(), ps = panes();
    const label = (tab) => {
      if (tab.named) return tab.name;
      const lead = all.find((a) => a.tab === tab.id) ?? ps.find((p) => p.tab === tab.id);
      return lead ? name(lead) : "Terminal";
    };
    return h_flex()
      .id("privacy-tabs")
      .size_full()
      .pl(8)
      .gap(4)
      .items_center()
      .overflow_x_hidden()
      .children(shown.map((tab) => h_flex()
        .id(`privacy-tab-${tab.id}`)
        .h(28)
        .min_w(0)
        .max_w(220)
        .px(10)
        .gap(7)
        .flex_shrink(1)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .text_size(12.5)
        .text_color(tab.active ? t.foreground : t.muted)
        .when(tab.active, (el) => el.bg(t.raised))
        .when(!tab.active, (el) => el.hover((s) => s.bg(t.hover)))
        .role("tab")
        .accessibility_label(`Tab ${tab.index}`)
        .on_click(() => run("tab.select", { id: tab.id }))
        .when(Boolean(tab.status), (el) => el.child(div().size(7).flex_none().rounded_full().bg(t[tab.status] ?? t.dim)))
        .child(div().min_w(0).truncate().child(mask(label(tab))))));
  }

  // In the terminal's place: that it is hidden, how to bring it back, and how the agents are doing.
  cover(cx) {
    animatePrivacy(this, cx);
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
      .opacity(coverOpacity())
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
  }
}
