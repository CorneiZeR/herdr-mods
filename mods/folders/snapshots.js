// Snapshots of what is open: every space with its tabs and each agent's chat, kept on this computer so a reboot, a
//  logout or a crash of herdr-core that lost the agents can bring them back. A recovered terminal gets its chat typed in
//  by `recovery.js`; a snapshot is what is left when there is no terminal to recover, a space is gone, the agent is on
//  another machine, or a recovery dropped the chat.
//
// One JSON file each under `${XDG_STATE_HOME:-~/.local/state}/herdr-kai/snapshots/`, a few KB: `{ version, at, spaces }`,
//  each space with its tabs as an archive records them (see `types.js`). One is taken every `snapshot_every` minutes when
//  something changed, and the newest `snapshot_keep` hours' worth are kept, counted in snapshots and not timed, so a
//  night with the computer off wears none away. A snapshot a start found lost is copied to `lost/` (the newest five),
//  out of that count, so the ones taken after it cannot push it out.

import { checking, exec, hc, notify, openOverlay, run, terminals } from "herdr";
import { tabsOf } from "./archive.js";
import { SHELLS, UNSAFE } from "./agents.js";
import { LABEL, keptChat, typedLine } from "./recovery.js";
import { restore, tabStarts } from "./restore.js";
import { folderOf } from "./rules.js";
import { agentSession } from "./sessions.js";
import { agents, folders, isFolder, localId, panes, setShared, shared, spaces } from "./store.js";
import { CONTINUE, busyAgents, continueMarks, moved, record, setting } from "./handoff.js";

/** @typedef {import("./types.js").Snapshot} Snapshot */
/** @typedef {import("./types.js").SnapshotSpace} SnapshotSpace */
/** @typedef {import("./types.js").SnapshotTab} SnapshotTab */
/** @typedef {import("./types.js").ArchivedTab} ArchivedTab */
/** @typedef {{ address: string, agent: string, session: string | null, cwd: string | null }} Running */
/** @typedef {{ space: SnapshotSpace, tab: SnapshotTab }} Missing */

export const VERSION = 1;
const DIR = '"${XDG_STATE_HOME:-$HOME/.local/state}/herdr-kai/snapshots"';
// `declined`: the `at` of the last snapshot a start offered and the person answered Not now.
const STATE = "folders.snapshots";
const LOST_KEPT = 5;
// Herdr lists its agents a little after it starts, and a recovery types its chats back in the first seconds.
const FIRST_LOOK = 20000;
// A resumed agent shows its chat once its agent has loaded it; it is looked for this often, for this long.
const MARK_EVERY = 2000;
const MARK_FOR = 120000;

export const every = () => Number(setting("snapshot_every"));
const kept = () => Math.max(2, Math.ceil((Number(setting("snapshot_keep")) * 60) / Math.max(1, every())));

// "8 spaces · 12 agents", for the dialog and the toasts.
/** @param {Snapshot | null | undefined} snapshot */
export function counts(snapshot) {
  const sp = snapshot?.spaces ?? [], agentCount = sp.reduce((n, s) => n + s.tabs.filter((c) => c.agent).length, 0);
  return { spaces: sp.length, agents: agentCount, text: `${sp.length} ${sp.length === 1 ? "space" : "spaces"} · ${agentCount} ${agentCount === 1 ? "agent" : "agents"}` };
}

// What is open now: each space, its folder and its own restore choice, color and pin, and its tabs as Archive records
//  them, with the agent's state then.
/** @returns {Promise<Snapshot>} */
export async function takeSnapshot() {
  const live = agents(), busy = busyAgents(), out = [];
  for (const s of spaces()) {
    const machine = s.machine ?? null, data = folders(machine), id = localId(s);
    const tabs = (await tabsOf(s)).map((c) => {
      const agent = c.agent ? live.find((a) => a.address === c.terminal) : null;
      return { ...c, status: agent?.status ?? null, background: Boolean(agent && busy.includes(agent.address)) };
    });
    out.push({ id: s.id, machine, name: s.named ? s.name : null, label: s.name, folder: folderOf(s, data, panes()),
      restore: data.restores?.[id] ?? null, color: data.colors?.[id] ?? null, pin: data.pins?.[id] ?? null, tabs });
  }
  return { version: VERSION, at: Date.now(), spaces: out };
}

/** @param {string} text */
const parse = (text) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && Number.isFinite(value.at) && Array.isArray(value.spaces) ? /** @type {Snapshot} */ (value) : null;
  } catch {
    return null;
  }
};

// Every snapshot on disk, newest first, the copies kept aside included (`lost: true`). A torn file is left out.
/** @returns {Promise<Snapshot[]>} */
export async function listSnapshots() {
  await moved;
  const script = `cd ${DIR} 2>/dev/null || exit 0; for f in *.json lost/*.json; do [ -f "$f" ] && printf '%s\\t%s\\n' "$f" "$(tr -d '\\n' < "$f")"; done; true`;
  const r = await exec("sh", ["-c", script]).catch(() => null);
  /** @type {Snapshot[]} */
  const out = [];
  for (const line of (r?.stdout ?? "").split("\n")) {
    const tab = line.indexOf("\t");
    const snapshot = tab < 0 ? null : parse(line.slice(tab + 1));
    if (snapshot) out.push({ ...snapshot, lost: line.startsWith("lost/") });
  }
  return out.sort((x, y) => y.at - x.at || Number(x.lost) - Number(y.lost));
}

// Written through a `.tmp` and `mv` into `dir` under the snapshots, then the oldest past `keep` removed.
/**
 * @param {string} dir
 * @param {Snapshot} snapshot
 * @param {number} keep
 */
async function write(dir, snapshot, keep) {
  if (checking()) return;

  await moved;
  const { lost: _, ...stored } = snapshot;
  const script = `mkdir -p ${DIR}/$1 && cd ${DIR}/$1 && printf '%s\\n' "$2" > "$3.tmp" && mv "$3.tmp" "$3.json"`
    + ' && ls *.json | sort -rn | tail -n +$(($4 + 1)) | while read -r f; do rm -f -- "$f"; done; true';
  await exec("sh", ["-c", script, "sh", dir, JSON.stringify(stored), String(snapshot.at), String(keep)]).catch(() => null);
}

/** @param {string} address */
const machineOf = (address) => (address.includes("/") ? address.split("/")[0] : null);

// The chat of every agent running now, as Archive finds it: in any live terminal, since Herdr lists an agent only once
//  it reported a status, which one just resumed may not have done yet. `only` limits it to those addresses.
/**
 * @param {(address: string) => boolean} [only]
 * @returns {Promise<Running[]>}
 */
export async function runningChats(only = () => true) {
  const out = [];
  for (const t of terminals().filter((each) => each.state === "live" && only(each.address))) {
    const found = await agentSession(machineOf(t.address), t.address);
    if (found) out.push({ address: t.address, agent: found.agent, session: found.session, cwd: found.cwd });
  }
  return out;
}

// The agents of a snapshot that run nowhere now: a chat by its id, an agent whose chat was not known by its agent and folder.
/**
 * @param {Snapshot | null | undefined} snapshot
 * @param {Running[]} running
 * @returns {Missing[]}
 */
export function notRunning(snapshot, running) {
  /** @param {SnapshotTab} c */
  const runs = (c) => running.some((r) => r.agent === c.agent && (c.session ? r.session === c.session : r.cwd === c.cwd));
  return (snapshot?.spaces ?? []).flatMap((space) => space.tabs.filter((c) => c.agent && !runs(c)).map((tab) => ({ space, tab })));
}

// Whether the shells of a snapshot's agents are all gone: no terminal at a snapshot agent's address still runs the
//  shell it ran then. Only a reboot, a logout or a crash of herdr-core does that; a chat closed while Herdr was up
//  leaves its shell, and is the person's own doing, not a loss.
/** @param {Snapshot} snapshot */
export function shellsGone(snapshot) {
  const now = new Map(terminals().map((t) => [t.address, t.pid]));
  return snapshot.spaces.every((s) => s.tabs.every((c) => !c.agent || !c.terminal || !c.shell || now.get(c.terminal) !== c.shell));
}

const declined = () => Number(/** @type {{ declined?: number } | null} */ (shared(STATE))?.declined ?? 0);
// Not now: that snapshot is not offered at a start again.
/** @param {number} at */
export const decline = (at) => setShared(STATE, { declined: at });

// The snapshot a start offers to bring back: the newest that holds an agent, the copies kept aside included, and not
//  waved away with Not now. Not simply the newest file: a start takes one of what the loss left, tabs with no agents,
//  which can bring nothing back.
/** @param {Snapshot[]} list */
export const toOffer = (list) => list.find((x) => x.at > declined() && counts(x).agents > 0) ?? null;

// `open(lost, missing)` opens the dialog that offers a lost snapshot back.
/** @typedef {(lost: number, missing: number) => void} Offer */

// At start: when the shells of the snapshot to offer are all gone and some of its agents run nowhere, it is kept aside
//  and the snapshots dialog opens on its offer, a window rather than a toast, which hides itself before a person away
//  from the screen sees it. Then a snapshot every `snapshot_every` minutes, when anything changed. Gives the function
//  that takes one now.
/**
 * @param {import("gpui-kit").Context} cx
 * @param {Offer} open
 */
export function startSnapshots(cx, open) {
  /** @type {string | null} */
  let last = null;
  let looked = Date.now();
  const take = async () => {
    looked = Date.now();
    const now = await takeSnapshot();
    const shown = JSON.stringify(now.spaces);
    if (shown === last) return;

    last = shown;
    await write("", now, kept());
  };
  cx.timer.after(FIRST_LOOK, (cx) => cx.spawn(async () => {
    if (every() <= 0) return;

    const list = await listSnapshots(), offer = toOffer(list);
    const missing = offer && shellsGone(offer) ? notRunning(offer, await runningChats()) : [];
    if (offer && missing.length) {
      await write("lost", offer, LOST_KEPT);
      const c = counts(offer);
      record({ kind: "snapshot-lost", snapshot: offer.at, spaces: c.spaces, agents: c.agents, missing: missing.length });
      open(offer.at, missing.length);
    }

    const newest = list.find((x) => !x.lost);
    last = newest ? JSON.stringify(newest.spaces) : null;
    await take();
  }));
  cx.timer.every(60000, (cx) => {
    if (every() > 0 && Date.now() - looked >= every() * 60000 - 1000) cx.spawn(async () => take());
  });
  return take;
}

// An agent cut off mid-turn: working, waiting on the person, or still running something behind an idle prompt.
/** @param {SnapshotTab} c */
export const needsContinuing = (c) => Boolean(c.agent) && (c.status === "working" || c.status === "blocked" || c.background);
/** @param {SnapshotTab} c */
const whyContinue = (c) => (c.background ? "ran something in the background" : c.status === "working" ? "was working" : "needed you");

/** @param {SnapshotTab} c */
const asArchived = ({ id: _, terminal: _terminal, shell: _shell, status: _status, background: _background, ...c }) => c;

// Types the chat into its own tab when that tab is still there with a bare shell in front, as a recovery would. False
//  when it is not, or its shell or line is one a recovery would not type either; a terminal whose label still holds
//  the chat counts as done, since its recovery types it.
/**
 * @param {import("herdr").SpaceInfo} s
 * @param {SnapshotTab} c
 * @param {Awaited<ReturnType<typeof tabStarts>>} starts
 */
async function typeInto(s, c, starts) {
  const terminal = s.tabs.some((tab) => tab.id === c.id) ? panes().find((p) => p.tab === c.id && p.terminal)?.terminal : null;
  if (!terminal || agents().some((a) => a.address === terminal)) return false;

  const reply = await hc(["get", terminal]).catch(() => null);
  /** @type {Record<string, any> | null} */
  let info = null;
  try {
    info = reply?.code === 0 ? JSON.parse(reply.stdout) : null;
  } catch {
    return false;
  }

  const shell = info?.foreground?.pid === info?.pid ? String(info?.foreground?.name ?? "").replace(/^-/, "") : "";
  if (!SHELLS.has(shell)) return false;
  if (keptChat(info?.labels?.[LABEL])?.session === c.session && c.session) return true;

  const agent = starts.table[c.agent ?? ""], command = starts.command(asArchived(c)), folder = starts.startIn(asArchived(c));
  if (!agent || !command || !folder || [folder, ...command, ...Object.values(c.env ?? {}).map(String)].some((part) => UNSAFE.test(part))) return false;

  const sent = await hc(["send", terminal, typedLine(shell, folder, c.env, agent.env ?? [], command)]).catch(() => null);
  return sent?.code === 0;
}

// A snapshot's agents that run nowhere come back as Restore brings an archived space back, with each agent's command
//  from `providers/`: in their own tab while it is there with a bare shell, else in a new tab of their space, else in
//  their space made again, one space at a time as the sidebar adopts each. The ones cut off mid-turn get marked.
/**
 * @param {number} at
 * @param {import("gpui-kit").Context} cx
 */
export async function restoreSnapshot(at, cx) {
  const snapshot = (await listSnapshots()).find((x) => x.at === at);
  if (!snapshot) {
    notify({ title: "Can't restore", body: "That snapshot is gone.", level: "error" });
    return;
  }

  const running = await runningChats();
  const missing = notRunning(snapshot, running);
  if (!missing.length) {
    notify({ title: "Nothing to restore", body: "Every agent of that snapshot is running.", level: "info" });
    return;
  }

  // The terminals that ran an agent before: a resumed one is any other, its own tab's shell included.
  const before = new Set(running.map((r) => r.address)), wanted = new Set(missing.map((m) => m.tab));
  /** @type {SnapshotSpace[]} */
  const gone = [];
  for (const space of snapshot.spaces) {
    const lost = space.tabs.filter((c) => wanted.has(c));
    const s = spaces().find((x) => x.id === space.id);
    if (lost.length && !s) gone.push(space);
    if (!lost.length || !s) continue;

    const machine = s.machine ?? null, starts = await tabStarts(machine, lost.map(asArchived), "resume");
    for (const c of lost) {
      if (await typeInto(s, c, starts)) continue;

      const folder = starts.startIn(asArchived(c)), argv = starts.argv(asArchived(c));
      const there = await isFolder(machine, folder);
      run("tab.new", { space: s.id, ...(c.name ? { name: c.name } : {}), ...(there ? { folder } : {}), ...(argv ? { argv } : {}), focus: false });
    }
  }

  // A space made again brings its other tabs back as shells, and only the agents that were missing.
  const queue = gone.map((space) => ({
    ...space, archived_at: snapshot.at,
    tabs: space.tabs.map((c) => (wanted.has(c) ? asArchived(c) : { ...asArchived(c), agent: null, session: null })),
  }));
  /** @param {import("gpui-kit").Context} cx */
  const next = (cx) => {
    if (shared("space-folders.new")) return void cx.timer.after(500, next);
    const space = queue.shift();
    if (space) cx.spawn(async (cx) => { await restore(space.machine, space, "resume", { archived: false }); cx.timer.after(500, next); });
  };
  next(cx);

  markContinue(missing.map((m) => m.tab).filter(needsContinuing), before, cx);
  const made = gone.length ? `, ${gone.length} ${gone.length === 1 ? "space" : "spaces"} made again` : "";
  notify({ title: `Restoring ${missing.length} ${missing.length === 1 ? "agent" : "agents"}`, body: `Snapshot: ${counts(snapshot).text}${made}.`, level: "success" });
}

// The resumed agents that were cut off mid-turn get the agent list's needs-you mark (`agents.continue`). Their
//  terminals are known only once each resumed agent shows its chat, so the terminals that ran no agent before the
//  restore are looked at every 2 s for up to 2 minutes. An agent whose chat was not known by its id is not marked.
/**
 * @param {SnapshotTab[]} tabs
 * @param {Set<string>} before
 * @param {import("gpui-kit").Context} cx
 */
export function markContinue(tabs, before, cx) {
  const left = new Map(tabs.filter((c) => c.session).map((c) => [c.session, c]));
  if (!left.size) return;

  const until = Date.now() + MARK_FOR;
  /** @param {import("gpui-kit").Context} cx */
  const look = (cx) => cx.spawn(async (cx) => {
    const marks = { ...continueMarks() };
    for (const found of await runningChats((address) => !before.has(address))) {
      const c = found.session ? left.get(found.session) : undefined;
      if (!c) continue;

      marks[found.address] = { why: whyContinue(c), at: Date.now() };
      left.delete(c.session ?? "");
      before.add(found.address);
    }
    setShared(CONTINUE, marks);
    if (left.size && Date.now() < until) cx.timer.after(MARK_EVERY, look);
  });
  cx.timer.after(MARK_EVERY, look);
}

// The snapshots dialog; with `lost`, on its offer to restore that snapshot, whose `missing` agents a start found gone.
/**
 * @param {number | null} [lost]
 * @param {number} [missing]
 */
export const openSnapshots = (lost = null, missing = 0) => openOverlay({ mod: "folders", kind: "dialog", width: 520, props: { snapshots: true, lost, missing } });
