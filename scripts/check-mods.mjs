// Fails when a dialog, a menu, the new tab menu, a pane header, a button of the two bars, privacy mode, the finish alerts or the
//  chat lookup stops doing what a review once found broken by hand: each case loads the mods in its own Node
//  process, so the module state one case leaves (the settings read, the folders copy, the finish list) never
//  decides the next. `node scripts/check-mods.mjs <case>` runs one case against the copies of `providers/` that
//  `just _providers` makes.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, failures } from "./gate.mjs";

const FOLDERS = "../mods/folders/";

// What every case shares: the stand-ins, the files the mods read, and the commands they ran.
const herdr = await import("herdr");
const gpui = await import("gpui-kit");
const { HOME, files, hooks, host, opened, closed, actions, notified, sharedState, logged } = herdr;
const CUSTOM = `${HOME}/.config/herdr-kai/agents.json`;
const SETTINGS = `${HOME}/.config/herdr-kai/settings.json`;
const t = herdr.theme();

// Every command but `sh`, which the stand-in answers, is recorded and answered with `answer`.
/** @type {string[][]} */
const ran = [];
let answer = { code: 0, stdout: "", stderr: "" };
hooks.exec = (command, args) => {
  if (command === "sh") return null;

  ran.push([command, ...args]);
  return answer;
};

/** @param {Record<string, any>} table the built-in agents a case runs with, in place of `providers/` */
async function stock(table) {
  const { STOCK } = await import(FOLDERS + "providers/index.js");
  for (const id of Object.keys(STOCK)) delete STOCK[id];
  Object.assign(STOCK, table);
}

/** @param {string} key */
const json = (key) => JSON.parse(files.get(key) ?? "null");

/** @param {Record<string, unknown> | string} [custom] what the user's agents.json holds, a string as it stands */
async function settingsDialog(custom) {
  await stock({ claude: { fresh: ["claude"], resume: ["claude", "--resume", "{session}"] } });
  if (custom) files.set(CUSTOM, typeof custom === "string" ? custom : JSON.stringify(custom));
  const { SettingsDialog } = await import(FOLDERS + "settings-dialog.js");
  const cx = gpui.context();
  const dialog = new SettingsDialog("ov", cx);
  await cx.settle();
  return { dialog, cx };
}

/**
 * @param {any} root
 * @param {string} id
 */
const click = (root, id, cx = gpui.context()) => {
  const element = gpui.byId(root, id);
  element.handlers.on_click({ modifiers: {} }, cx);
  return element;
};
/**
 * @param {any} root
 * @param {string} key
 */
const press = (root, key, cx = gpui.context()) => root.handlers.on_key_down({ key, modifiers: {} }, cx);
const tick = async () => { for (let n = 0; n < 20; n++) await new Promise((resolve) => setTimeout(resolve, 0)); };

// Time moved on by `ms`, for the mods' "read again after a few seconds".
let shift = 0;
const realNow = Date.now;
Date.now = () => realNow() + shift;

// A clock only `advance` moves, with the `cx.sleep` the finish alerts wait on.
function fakeClock() {
  let clock = 1_000_000;
  Date.now = () => clock;
  /** @type {{ at: number, resolve: () => void }[]} */
  const sleepers = [];
  /** @type {any} */
  const cx = { spawn: (/** @type {any} */ body) => body(cx), sleep: (/** @type {number} */ ms) => new Promise((resolve) => sleepers.push({ at: clock + ms, resolve: () => resolve(undefined) })) };
  /** @param {number} to */
  const advance = async (to) => {
    for (;;) {
      sleepers.sort((a, b) => a.at - b.at);
      if (!sleepers.length || sleepers[0].at > to) break;

      const next = /** @type {{ at: number, resolve: () => void }} */ (sleepers.shift());
      clock = next.at;
      next.resolve();
      await tick();
    }
    clock = to;
  };
  return { cx, advance, now: () => clock };
}

// The finish alerts of agent-list and toast-filter together, as Herdr runs them; `finish` posts one agent's finish toast.
/** @param {Record<string, unknown>} settings */
async function finishAlerts(settings) {
  files.set(SETTINGS, JSON.stringify({ version: 2, finish_toast: "always", ...settings }));
  const clock = fakeClock();
  const filter = await import("../mods/toast-filter/handoff.js");
  await filter.readSettings();
  const { default: Toast } = await import("../mods/toast-filter/main.js");
  const { FinishAlerts } = await import("../mods/agent-list/finish.js");
  const list = await import("../mods/agent-list/handoff.js");
  await list.readSettings();
  const alerts = new FinishAlerts();
  host.agents = [{ address: "t1", status: "done" }, { address: "t2", status: "done" }];
  let n = 0;
  /** @param {string} terminal */
  const finish = (terminal) => {
    host.props = { overlay: `o${++n}`, level: "info", title: `${terminal} finished`, action: { name: "agent.focus", args: { terminal } } };
    new Toast().init();
    alerts.watch(clock.cx);
  };
  const verdicts = () => logged.map((line) => JSON.parse(line)).filter((entry) => entry.kind === "finish").map((entry) => [entry.overlay, entry.verdict, entry.reason ?? null]);
  const reread = async () => { await filter.readSettings(); await list.readSettings(); await tick(); };
  return { ...clock, finish, verdicts, reread, listRead: list.setting };
}

// The agent list drawn once over `list`, as a popup when `props` says so, in an object: an element is a thenable to
//  `await`, since the stand-in answers every name. `agent` makes one agent of a space.
/**
 * @param {Record<string, any>[]} list
 * @param {Record<string, any>} [props]
 */
async function agentList(list, props = {}) {
  // Node's own `localStorage` needs `--localstorage-file`; the list only keeps its folds and times there.
  Object.defineProperty(globalThis, "localStorage", { value: { getItem: () => null, setItem() {} }, configurable: true });
  const { default: Agents } = await import("../mods/agent-list/main.js");
  host.agents = list;
  host.props = props;
  const view = Object.create(Agents.prototype);
  Object.assign(view, { background: {}, workflows: {}, folded: {}, changed: {}, active: new Set(), hot: null, hovered: null, listed: new Map() });
  return { root: view.draw(gpui.context()) };
}
/**
 * @param {number} n
 * @param {string} status
 */
const agent = (n, status, space = "s1", space_name = "acme-api") => ({ address: `t${n}`, tab: `c${n}`, space, space_name, status, app: "claude-code", program: { key: "claude", name: "Claude Code" }, seq: n, title: "" });

// The degrees each arc of a ring covers, by its colour, from the points it was drawn through.
/** @param {any} root */
function arcs(root) {
  /** @param {string[]} point */
  const angle = ([x, y]) => (Math.atan2(parseFloat(y) - 50, parseFloat(x) - 50) * 180) / Math.PI;
  return [...gpui.walk(root)].filter((el) => el.kind === "path")
    .map((el) => [el.props.bg, Math.round((angle(el.props.path.arcs.at(-1).to) - angle(el.props.path.from) + 720) % 360)]);
}

// The notes under a setting and in the agent list when a write is refused (the file changed since it was read) or the
//  file does not parse.
/** @param {"refused" | "broken"} how */
async function writeNotes(how) {
  const { SETTINGS: SPECS } = await import(FOLDERS + "handoff.js");
  files.set(SETTINGS, how === "broken" ? "{ oops" : JSON.stringify({ version: 2 }));
  const { dialog, cx } = await settingsDialog(how === "broken" ? "{ oops" : { version: 2, mine: { fresh: ["mine"] } });
  if (how === "refused") {
    // A hand edit lands on each file just after the save read it, so the write finds it changed.
    const get = files.get.bind(files);
    const edited = new Set();
    files.get = (key) => {
      const text = get(key);
      if ((key === SETTINGS || key === CUSTOM) && !edited.has(key)) {
        edited.add(key);
        files.set(key, `${text}\n`);
      }
      return text;
    };
  }
  dialog.saveSetting(SPECS.find((spec) => spec.key === "finish_wait"), 7, cx);
  await cx.settle();
  dialog.section = "Agent commands";
  dialog.forget("mine", cx);
  await cx.settle();
  for (const [file, note] of [["settings.json", dialog.settingProblems.finish_wait], ["agents.json", dialog.problem]]) {
    const why = how === "refused" ? "it changed since it was read." : "it is not valid JSON: ";
    const text = String(note);
    expect(`The note when ${file} cannot be written, ${how}`, [text.startsWith(`~/.config/herdr-kai/${file} could not be written: ${why}`), text.endsWith(" Fix it if needed, then try again.")], [true, true]);
  }
}

// What the folders mod finds and resumes for an agent started by `script` (given a scratch home), with a Claude Code
//  session file under `<home>/<dir>` and Herdr's own `CLAUDE_CONFIG_DIR` pointing elsewhere. Herdr names `script` as
//  the terminal's foreground, or with `hidden` names none and `script` as the terminal's shell, as it does for Codex.
//  Its cases run on Linux only, where `/proc` gives the agent's values.
/**
 * @param {(home: string) => string} script
 * @param {string} dir
 * @param {{ app?: string, hidden?: boolean }} [how]
 */
async function agentUnder(script, dir, { app = "claude-code", hidden = false, shellInFront = false } = {}) {
  const { agentSession } = await import(FOLDERS + "sessions.js");
  const { agentTable, chatArgv, startArgv } = await import(FOLDERS + "agents.js");
  const scratch = fileURLToPath(new URL("../node_modules/.cache/check-mods/", import.meta.url));
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(scratch);
  mkdirSync(`${home}/${dir}/sessions`, { recursive: true });
  hooks.exec = (command, args) => {
    const reply = spawnSync(command, args, { encoding: "utf8", env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "/elsewhere" } });
    return { code: reply.status ?? 1, stdout: reply.stdout, stderr: reply.stderr };
  };

  const front = Number(spawnSync("sh", ["-c", `${script(home)} > /dev/null 2>&1 & echo $!`], { encoding: "utf8" }).stdout.trim());
  await new Promise((resolve) => setTimeout(resolve, 300));
  const children = (/** @type {number} */ pid) => spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number)).filter(([, parent]) => parent === pid).map(([child]) => child);
  const below = [...children(front), ...children(front).flatMap(children)];
  const agent = below.at(-1) ?? front;
  writeFileSync(`${home}/${dir}/sessions/${agent}.json`, JSON.stringify({ sessionId: "chat-1", cwd: "/w" }));
  const terminal = hidden ? { pid: front, foreground: null } : { pid: shellInFront ? front : process.pid, foreground: { pid: front, name: "x", argv: ["x"], cwd: "/w" } };
  hooks.hc = () => ({ code: 0, stdout: JSON.stringify({ ...terminal, cwd: "/w", title: "x", status: { app } }), stderr: "" });

  const found = await agentSession(null, "t1");
  spawnSync("kill", [String(front), ...below.map(String)]);
  rmSync(home, { recursive: true, force: true });
  const claude = (await agentTable()).claude;
  return { found, argv: startArgv("fish", /** @type {string[]} */ (chatArgv(claude, "chat-1")), found?.env, claude.env ?? []), home };
}

// The sidebar's rows as they draw with `settings`, with no window behind them.
/** @param {Record<string, unknown>} settings */
async function sidebar(settings) {
  files.set(SETTINGS, JSON.stringify({ version: 2, ...settings }));
  const { readSettings } = await import(FOLDERS + "handoff.js");
  const { Sidebar } = await import(FOLDERS + "sidebar.js");
  await readSettings();
  const bar = Object.create(Sidebar.prototype);
  Object.assign(bar, { pressed: null, moving: null, overMove: null, overFolder: null, hovered: null, foldedRepos: new Set() });
  return bar;
}

// The shell Herdr starts argvs through in the `env-file-` cases, and whether a new space was already marked for its
//  folder when the machine was asked for it.
let envShell = "bash";
let markedBeforeShell = false;

// A folder `f1` whose environment file holds `text` at `~/<dir>/acme.env` (no file for null), in a home of its own
//  holding a `claude` and a stand-in login shell that print what they were given; `test` runs for real.
/**
 * @param {string | null} text
 * @param {string} dir
 */
async function envFolder(text, dir) {
  const scratch = fileURLToPath(new URL("../node_modules/.cache/check-mods/", import.meta.url));
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(scratch);
  mkdirSync(`${home}/${dir}`, { recursive: true });
  mkdirSync(`${home}/bin`);
  const file = `${home}/${dir}/acme.env`;
  if (text !== null) writeFileSync(file, text);
  writeFileSync(`${home}/bin/claude`, '#!/bin/sh\necho "binary ${CLAUDE_CONFIG_DIR-unset} ${KEY_A-unset} $*"\n', { mode: 0o755 });
  writeFileSync(`${home}/bin/fake-shell`, '#!/bin/sh\necho "fake shell ${KEY_A-unset} $*"\n', { mode: 0o755 });
  hooks.exec = (command, args) => {
    if (command === "test") return { code: spawnSync(command, args).status ?? 1, stdout: "", stderr: "" };
    if (command === "sh" && args[1].includes("SHELL##")) {
      markedBeforeShell = sharedState.has("space-folders.new");
      return { code: 0, stdout: envShell, stderr: "" };
    }
    if (command === "sh" && args[1].includes('"$HOME"')) return { code: 0, stdout: home, stderr: "" };
    if (command === "sh" && args[1].startsWith("ls ")) return { code: 0, stdout: spawnSync(command, args, { encoding: "utf8" }).stdout, stderr: "" };
    return null;
  };

  const data = { list: [{ id: "f1", name: "acme", folded: false, path: home, env: `~/${dir}/acme.env` }], folder_by_space: {}, archive: [], colors: {}, version: 4 };
  const store = await import(FOLDERS + "store.js");
  // `expand` keeps the home it asked for first, so a second folder in one case would point into the first home.
  store.homes[store.key(null)] = home;
  sharedState.set("space-folders", { [store.key(null)]: data });
  files.set(herdr.FOLDERS_FILE, JSON.stringify(data));
  return { home, file, folder: "f1" };
}

// A world for the snapshot cases: each terminal of `world.terminals` runs a shell (`shell` its pid) and, with `app`, an
//  agent (`pid`) on chat `session` in `cwd`, which a stand-in `find` of Claude Code and Codex names. `hc send` is kept in
//  `world.sent`, and the snapshots are written and pruned by their real scripts under a scratch state home.
/** @param {Record<string, unknown>} settings */
async function snapshotWorld(settings) {
  files.set(SETTINGS, JSON.stringify({ version: 2, ...settings }));
  const { readSettings } = await import(FOLDERS + "handoff.js");
  await readSettings();
  await stock({
    claude: { fresh: ["claude"], resume: ["claude", "--resume", "{session}"], find: { run: "true", session: "id" } },
    codex: { fresh: ["codex"], resume: ["codex", "resume", "{session}"], find: { run: "true", session: "id" } },
  });
  const scratch = fileURLToPath(new URL("../node_modules/.cache/check-mods/", import.meta.url));
  mkdirSync(scratch, { recursive: true });
  const state = mkdtempSync(scratch);
  /** @type {{ terminals: Record<string, { shell: number, app?: string, pid?: number, session?: string, cwd: string, labels?: Record<string, string> }>, sent: string[][], state: string }} */
  const world = { terminals: {}, sent: [], state };
  const done = { code: 0, stdout: "", stderr: "" };
  hooks.hc = (args) => {
    if (args[0] === "send") {
      world.sent.push(args);
      return done;
    }

    const at = world.terminals[args[1]];
    if (args[0] !== "get" || !at) return { ...done, code: 1 };

    const name = at.app === "claude-code" ? "claude" : at.app ?? "bash";
    const foreground = { pid: at.app ? at.pid : at.shell, name, argv: [name], cwd: at.cwd };
    return { ...done, stdout: JSON.stringify({ address: args[1], state: "live", pid: at.shell, foreground, cwd: at.cwd, title: "x", status: at.app ? { app: at.app } : null, labels: at.labels ?? {} }) };
  };
  hooks.exec = (command, args) => {
    // The agent's own process: the one Herdr names in front.
    if (command === "sh" && args[1].startsWith("pid=$1")) return { ...done, stdout: `${args[3]}\n` };
    // A `find` run: `sh -c <script> sh $PID $SHELL_PID $FOLDER $TITLE`.
    if (command === "env") {
      const pid = Number(args[args.indexOf("sh") + 4]);
      const at = Object.values(world.terminals).find((each) => each.app && each.pid === pid);
      return { ...done, stdout: at ? JSON.stringify({ id: at.session }) : "" };
    }
    if (command === "sh" && args[1].includes("herdr-kai/snapshots")) {
      const reply = spawnSync("sh", args, { encoding: "utf8", env: { PATH: process.env.PATH, HOME: state, XDG_STATE_HOME: state } });
      return { code: reply.status ?? 1, stdout: reply.stdout, stderr: reply.stderr };
    }
    if (command === "sh" && args[1].includes("SHELL")) return { ...done, stdout: "bash" };
    if (command === "test") return done;
    return null;
  };
  const snapshots = await import(FOLDERS + "snapshots.js");
  return { world, snapshots, kept: () => spawnSync("sh", ["-c", `cd ${state}/herdr-kai/snapshots && ls *.json lost/*.json 2>/dev/null`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean) };
}

// Two spaces: `s1` with a working Claude Code agent (`t1`, chat-1) and a Codex agent idle with a shell behind it (`t2`,
//  chat-2), `s2` with an idle Claude Code agent (`t3`, chat-3) and a plain shell (`t4`).
/** @param {Awaited<ReturnType<typeof snapshotWorld>>["world"]} world */
function snapshotSpaces(world) {
  world.terminals = {
    t1: { shell: 101, app: "claude-code", pid: 201, session: "chat-1", cwd: "/w" },
    t2: { shell: 102, app: "codex", pid: 202, session: "chat-2", cwd: "/w" },
    t3: { shell: 103, app: "claude-code", pid: 203, session: "chat-3", cwd: "/v" },
    t4: { shell: 104, cwd: "/v" },
  };
  host.spaces = [
    { id: "s1", name: "api", named: true, machine: null, folder: "/w", tabs: [{ id: "c1", name: "1", named: false }, { id: "c2", name: "review", named: true }] },
    { id: "s2", name: "web", named: false, machine: null, folder: "/v", tabs: [{ id: "c3", name: "1", named: false }, { id: "c4", name: "2", named: false }] },
  ];
  host.panes = [{ tab: "c1", terminal: "t1", cwd: "/w" }, { tab: "c2", terminal: "t2", cwd: "/w" }, { tab: "c3", terminal: "t3", cwd: "/v" }, { tab: "c4", terminal: "t4", cwd: "/v" }];
  host.agents = [
    { address: "t1", space: "s1", tab: "c1", status: "working", app: "claude-code" },
    { address: "t2", space: "s1", tab: "c2", status: "idle", app: "codex" },
    { address: "t3", space: "s2", tab: "c3", status: "idle", app: "claude-code" },
  ];
  host.terminals = Object.entries(world.terminals).map(([address, at]) => ({ address, pid: at.shell, state: "live" }));
  sharedState.set("agents.busy", ["t2"]);
}

// What a reboot leaves: the tabs' terminals back as bare shells under new pids, no agent running.
/** @param {Awaited<ReturnType<typeof snapshotWorld>>["world"]} world */
function reboot(world) {
  for (const [address, at] of Object.entries(world.terminals)) world.terminals[address] = { shell: at.shell + 1000, cwd: at.cwd };
  host.agents = [];
  host.terminals = Object.entries(world.terminals).map(([address, at]) => ({ address, pid: at.shell, state: "live" }));
}

// The Spaces list drawn under the sort `sort`: four folders, the spaces in them and in none, a checkout `core` with its
//  worktree `aaa-wt` under it, and when each saw activity. `drawn` lists the folder heads and spaces in drawn order.
//  `nest`: `alpha` and `Beta 2` sit inside `Zeta`, and `dup` saw activity after every space of `Zeta` but before
//  the worktree in `Beta 2`.
/**
 * @param {string} sort
 * @param {boolean} [nest]
 */
async function sortedSidebar(sort, nest = false) {
  const store = await import(FOLDERS + "store.js");
  /** @param {string} id @param {string} name @param {number | null} [at] a tab's last change */
  const space = (id, name, at = null) => ({ id, name, status: "idle", tabs: [{ id: `${id}-t`, changed_at: at }], active: false, folder: `/w/${id}`, machine: null });
  host.spaces = [space("s2", "api-10"), space("s1", "web", 500), space("s3", "API-2"), space("s4", "dup", nest ? 950 : null), space("s5", "Dup"), space("s7", "émile", 800),
    space("s6", "zed", 700), space("s8", "core"), space("s9", "aaa-wt"), space("s10", "mid"), space("s11", "one", 100)];
  host.agents = [{ address: "t3", space: "s3", since: 900 }, { address: "t9", space: "s9", since: 1000 }];
  host.panes = [];
  const inZeta = nest ? { parent: "f1" } : {};
  const data = { version: 4, list: [{ id: "f2", name: "beta 10" }, { id: "f4", name: "alpha", ...inZeta }, { id: "f1", name: "Zeta" }, { id: "f3", name: "Beta 2", ...inZeta }],
    folder_by_space: { s1: "f1", s2: "f1", s3: "f1", s4: "f2", s5: "f2", s10: "f3", s8: "f3", s11: "f4" }, archive: [] };
  sharedState.set("space-folders", { [store.key(null)]: data });
  files.set(herdr.FOLDERS_FILE, JSON.stringify(data));
  sharedState.set("space.sort", sort);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
  const bar = await sidebar({});
  const repo = '[null,"/r"]';
  Object.assign(bar, {
    machines: [], folded: new Set(), openArchives: new Set(), seen: [], born: {}, shown: new Set(host.spaces.map((s) => s.id)),
    repos: { git: { '[null,"/w/s8"]': { name: "r", branch: "main", ahead: 0, behind: 0, repo, linked: false }, '[null,"/w/s9"]': { name: "r", branch: "b", ahead: 0, behind: 0, repo, linked: true } } },
  });
  const drawn = () => [...gpui.walk(bar.view(t))].map((el) => el.props?.id ?? "").filter((id) => /^(folder-f|space-s)\d+$/.test(id)).map((id) => id.replace(/^(folder|space)-/, ""));
  return { bar, drawn };
}

/** @type {Record<string, () => Promise<void>>} */
const CASES = {
  async "open-folder"() {
    const { dialog, cx } = await settingsDialog();
    expect("No agents.json before Open the folder", [files.get(CUSTOM), dialog.customText], [undefined, null]);

    await dialog.openFolder(cx);
    await cx.settle();
    expect("Open the folder writes an empty agents.json and opens its folder", [files.get(CUSTOM), ran.at(-1), dialog.customText], ['{\n  "version": 2\n}\n', ["xdg-open", `${HOME}/.config/herdr-kai`], '{\n  "version": 2\n}\n']);

    dialog.edit(null, cx);
    dialog.name.set_value("my-agent");
    dialog.inputs.fresh.set_value("my-agent --fast");
    dialog.saveEdit(cx);
    await cx.settle();
    expect("An agent added after Open the folder is saved", [json(CUSTOM), dialog.problem, dialog.editing], [{ version: 2, "my-agent": { fresh: ["my-agent", "--fast"] } }, null, null]);
  },

  async "open-twice"() {
    const { dialog, cx } = await settingsDialog();
    await Promise.all([dialog.openFolder(cx), dialog.openFolder(cx)]);
    await cx.settle();
    const opener = ["xdg-open", `${HOME}/.config/herdr-kai`];
    expect("Open the folder pressed twice opens it twice with no toast", [ran.filter((command) => command[0] !== "mkdir"), notified], [[opener, opener], []]);

    dialog.edit(null, cx);
    dialog.name.set_value("x");
    dialog.inputs.fresh.set_value("x");
    dialog.saveEdit(cx);
    await cx.settle();
    expect("An agent added after a double Open the folder is saved", [json(CUSTOM), dialog.problem], [{ version: 2, x: { fresh: ["x"] } }, null]);

    answer = { code: 1, stdout: "", stderr: "" };
    for (const [platform, command, toasts] of [["windows", ["explorer", "\\home\\user\\.config\\herdr-kai"], 0], ["macos", ["open", `${HOME}/.config/herdr-kai`], 1]]) {
      host.platform = String(platform);
      ran.length = 0;
      const before = notified.length;
      await dialog.openFolder(cx);
      expect(`Open the folder on ${platform}, its opener failing`, [ran, notified.length - before], [[command], toasts]);
    }
  },

  async "agent-titles"() {
    const { namer } = await import("../mods/agent-list/name.js");
    const terminals = [{ address: "t1", cwd: "/w/repo", labels: { "pi.session": "named" } }, { address: "t2", cwd: "/w/repo" }, { address: "t3", cwd: "/w/repo" }];
    const name = namer({ terminals, spaces: [], agents: [] });
    expect("Each agent's title is read by its own provider, and another agent's mark reads as left behind", [
      name({ address: "t1", program: { key: "pi", name: "Pi" }, title: "π - fix bug - repo" }),
      name({ address: "t2", program: { key: "pi", name: "Pi" }, title: "π - fix bug - repo" }),
      name({ address: "t2", program: { key: "opencode", name: "OpenCode" }, title: "OC | fix bug" }),
      name({ address: "t3", program: { key: "claude", name: "Claude Code" }, title: "OC | fix bug" }),
    ], ["named", "fix bug", "fix bug", "Claude Code"]);
  },

  async "pane-head"() {
    const { default: PaneHead } = await import("../mods/pane-head/main.js");
    const pane = { pane: "p2", terminal: "t2", tab: "b", title: "pi", name: null, cwd: `${HOME}/project`, program: { key: "pi", name: "Pi", agent: true }, status: "working", focused: true, zoomed: false };
    host.panes = [pane];
    host.terminals = [{ address: "t2", labels: {} }];
    host.layout = { id: "root", children: [{ id: "sidebar-lists", active: "lists" }] };
    host.props = { pane: "p2" };
    const head = new PaneHead();
    head.init();
    head.hovered = true;
    for (const id of ["pane-head-p2", "ph-r-p2", "ph-d-p2", "ph-z-p2", "ph-x-p2"]) click(head.render(), id);
    expect("Focus, both splits, zoom and close each target their own pane", actions.splice(0), [
      ["pane.focus", { pane: "p2" }],
      ["pane.split", { direction: "right", pane: "p2" }],
      ["pane.split", { direction: "down", pane: "p2" }],
      ["pane.zoom", { pane: "p2" }],
      ["pane.close", { pane: "p2" }],
    ]);
    expect("The folder reads from home", gpui.text(head.render()).includes("~/project"), true);
    const bounds = { x: 0, y: 0, width: 400, height: 28 };
    gpui.byId(head.render(), "pane-head-p2").handlers.on_window_mouse_move({ local_position: { x: 20, y: 10 }, bounds }, gpui.context());
    const held = head.hovered;
    gpui.byId(head.render(), "pane-head-p2").handlers.on_window_mouse_move({ local_position: { x: 20, y: 40 }, bounds }, gpui.context());
    expect("A hovered pane header lets go when the pointer moves outside it, as when it left the window from it", [held, head.hovered], [true, false]);

    pane.status = "done";
    head.hovered = false;
    const dot = () => [...gpui.walk(head.render())].some((el) => el.props?.bg === t.done);
    host.terminals[0].labels.settled = "1:1";
    const underLists = dot();
    host.layout.children[0].active = "inbox";
    expect("A settled agent's done dot goes only while the inbox shows", [underLists, dot()], [true, false]);

    pane.status = "blocked";
    expect("An agent that needs you shows its mark", [...gpui.walk(head.render())].some((el) => el.props?.text_color === t.blocked), true);

    host.props = { pane: "missing" };
    expect("A pane that is gone draws nothing", gpui.byId(head.render(), "pane-head-p2"), null);
  },

  async "tab-bar"() {
    const { default: TabBar } = await import("../mods/tab-bar/main.js");
    host.spaces = [{ id: "s1", name: "web", active: true, tabs: [{ id: "a", active: true }, { id: "b" }] }];
    host.panes = [];
    host.agents = [{ address: "t1", tab: "a", status: "done" }, { address: "t2", tab: "b", status: "done" }];
    host.terminals = [{ address: "t1", labels: { settled: "1:1" } }, { address: "t2", labels: {} }];
    host.layout = { id: "root", children: [{ id: "sidebar-lists", active: "inbox" }] };
    const bar = new TabBar();
    bar.init({}, { spawn() {} });
    /** @param {string} id */
    const dot = (id) => [...gpui.walk(gpui.byId(bar.render(), id))].some((el) => el.props?.bg === t.done);
    expect("With the inbox showing, a settled agent's tab drops its done dot and the others keep theirs", [dot("tab-a"), dot("tab-b")], [false, true]);
  },

  async "sidebar-head-buttons"() {
    const { default: SidebarHead } = await import("../mods/sidebar-head/main.js");
    host.layout = { id: "root", children: [{ id: "sidebar-lists", active: "lists" }] };
    const head = new SidebarHead();
    head.init({}, gpui.context());
    click(head.render(), "sidebar-mode");
    host.layout.children[0].active = "inbox";
    click(head.render(), "sidebar-mode");
    click(head.render(), "sidebar-toggle");
    host.commands.push("sidebar");
    await tick();
    expect("The mode button shows the inbox, then the lists again, the toggle hides the sidebar, and the sidebar key switches", actions.splice(0), [
      ["layout.select", { stack: "sidebar-lists", child: "inbox" }],
      ["layout.select", { stack: "sidebar-lists", child: "lists" }],
      ["layout.toggle", { id: "sidebar" }],
      ["layout.select", { stack: "sidebar-lists", child: "lists" }],
    ]);
  },

  async "tab-bar-buttons"() {
    const { default: TabBar } = await import("../mods/tab-bar/main.js");
    host.spaces = [{ id: "s1", name: "web", active: true, tabs: [{ id: "a", active: true }, { id: "b" }, { id: "c" }] }];
    host.panes = [];
    host.agents = [];
    host.terminals = [];
    host.window = { buttons: true };
    host.layout = { id: "root", children: [{ id: "sidebar", hidden: true }, { id: "view", active: "main" }] };
    const bar = new TabBar();
    bar.init({}, gpui.context());
    const cx = gpui.context();
    /**
     * @param {string} id
     * @param {string} name
     * @param {Record<string, unknown>} [event]
     */
    const fire = (id, name, event = {}) => gpui.byId(bar.render(), id).handlers[name]({ click_count: 1, modifiers: {}, ...event }, cx);
    fire("tab-b", "on_mouse_down:left");
    fire("tab-b", "on_mouse_up:left");
    fire("tab-a", "on_mouse_down:left");
    fire("tab-c", "on_mouse_up:left");
    fire("tab-b", "on_mouse_down:left", { click_count: 2 });
    fire("tab-b", "on_mouse_up:left");
    for (const id of ["close-a", "view-toggle", "tab-new", "sidebar-toggle", "minimize", "maximize", "close-window"]) click(bar.render(), id, cx);
    const strip = bar.render();
    strip.handlers.on_scroll_wheel({ delta: { y: 3 } }, cx);
    strip.handlers.on_scroll_wheel({ delta: { y: -3 } }, cx);
    expect("A tab is selected, dragged to a new place and renamed, and every button runs its own command", actions.splice(0), [
      ["tab.select", { id: "b" }],
      ["tab.move", { id: "a", index: 3 }],
      ["tab.rename", { id: "b" }],
      ["tab.select", { id: "b" }],
      ["tab.close", { id: "a" }],
      ["layout.select", { stack: "view", child: "agent" }],
      ["tab.new", undefined],
      ["layout.toggle", { id: "sidebar" }],
      ["window.minimize", undefined],
      ["window.maximize", undefined],
      ["window.close", undefined],
      ["tab.prev", undefined],
      ["tab.next", undefined],
    ]);
    fire("tab-c", "on_mouse_down:right");
    expect("A right click on a tab opens its menu", opened.splice(0), [{ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: "c", space: "s1" } } }]);

    fire("tab-a", "on_mouse_down:left");
    bar.render().handlers["on_mouse_up:left"]({}, cx);
    fire("tab-c", "on_mouse_up:left");
    bar.render().handlers.on_scroll_wheel({ delta: { y: 0.5 } }, cx);
    host.layout.children[1].active = "agent";
    bar.render().handlers.on_scroll_wheel({ delta: { y: 3 } }, cx);
    bar.render().handlers.on_scroll_wheel({ delta: { y: -3 } }, cx);
    host.commands.push("view");
    await tick();
    expect("A press let go off the tabs moves nothing, a nudge of the wheel does nothing, the wheel steps agents in the agent view, and the view key switches", actions.splice(0), [
      ["tab.select", { id: "c" }],
      ["agent.prev", undefined],
      ["agent.next", undefined],
      ["layout.select", { stack: "view", child: "main" }],
    ]);
  },

  async "new-tab"() {
    const { default: NewTab } = await import("../mods/new-tab/main.js");
    host.spaces = [
      { id: "s1", name: "web", folder: "/w/web", machine: null, active: false, tabs: [] },
      { id: "s2", name: "api", folder: "/w/api", machine: null, active: true, tabs: [] },
    ];
    host.props = { overlay: "ov" };
    host.layout = { id: "root", children: [{ id: "view", active: "agent" }] };
    const menu = new NewTab();
    menu.init();
    const cx = gpui.context();
    herdr.sharedState.set("space.colors", { s1: "ansi3" });
    /** @param {string} id */
    const fills = (id) => [...gpui.walk(gpui.byId(menu.render(), id))].map((el) => el.props?.bg).filter(Boolean);
    expect("Each space's avatar takes its own colour, the default where it has none", [fills("space-s1").includes("#e3814f"), fills("space-s2").includes("#22a99a")], [true, true]);
    herdr.sharedState.delete("space.colors");
    expect("The shown space comes first, then New space, then the rest", gpui.text(menu.render()).split(" | ").filter((s) => ["api", "web", "New space"].includes(s)), ["api", "New space", "web"]);

    click(menu.render(), "space-s1");
    expect("A space picked closes the menu, leaves the agent view and opens a tab there", [closed.splice(0), actions.splice(0)],
      [["ov"], [["layout.select", { stack: "view", child: "main" }], ["tab.new", { space: "s1" }]]]);

    host.layout = {};
    menu.input.type("new", cx);
    menu.input.emit("submit", cx);
    expect("Typing filters the rows, and Enter takes the first left: New space, made by the folders mod in the start folder, not by Herdr in the focused terminal's", actions.splice(0), [["folders.new", undefined]]);

    menu.input.type("", cx);
    menu.render().handlers.on_key_down({ key: "2", modifiers: { platform: true } }, cx);
    expect("⌘2 takes the second space, New space aside", actions.splice(0), [["tab.new", { space: "s1" }]]);

    menu.render().handlers.on_key_down({ key: "up", modifiers: {} }, cx);
    menu.input.emit("submit", cx);
    expect("Up from the top wraps to the last row", actions.splice(0), [["tab.new", { space: "s1" }]]);

    host.spaces = Array.from({ length: 10 }, (_, i) => ({ id: `n${i + 1}`, name: `space ${i + 1}`, folder: "/w", machine: null, active: false, tabs: [] }));
    const marks = gpui.text(menu.render()).split(" | ").filter((s) => s.startsWith("⌘"));
    expect("The first nine spaces show ⌘1 to ⌘9, the tenth none", [marks.length, marks.at(-1)], [9, "⌘9"]);
  },

  async "footer"() {
    const { footerView } = await import(FOLDERS + "footer.js");
    const { archiveMenuView } = await import(FOLDERS + "menus.js");
    const footer = footerView(t);
    const settings = gpui.byId(footer, "settings-open"), mods = gpui.byId(footer, "settings-mods");
    settings.handlers.on_click();
    mods.handlers.on_click();
    expect("Settings opens Herdr's settings, Mod settings the mods' dialog", [gpui.text(settings), actions, gpui.text(mods), opened], [
      "Settings", [["app.settings", undefined]], "Mod settings", [{ mod: "folders", kind: "dialog", width: 700, height: 0.7, props: { settings: true } }],
    ]);
    /** @param {any} root */
    const dots = (root) => [...gpui.walk(gpui.byId(root, "settings-open"))].filter((el) => el.props?.bg === "theme.accent").length;
    const idle = dots(footer);
    host.updates = { app: { ready: true } };
    expect("Settings carries a dot while a Herdr update is ready", [idle, dots(footerView(t))], [0, 1]);

    sharedState.set("space-folders", { "": { version: 4, list: [{ id: "f1", name: "work" }], folder_by_space: {} } });
    const menu = archiveMenuView(t, { folder: "f1", machine: null, overlay: "o" });
    expect("The archive menu names the dialog Mod settings", gpui.text(menu), "Restoring in this folder | As in Mod settings: resume the chat | ✓ | Resume the chat |  | Start a new chat | ");
  },

  async "destroy"() {
    const { folderMenuView, archivedMenuView } = await import(FOLDERS + "menus.js");
    const store = await import(FOLDERS + "store.js");
    const archive = [{ id: "a1", label: "api", folder: "f1", archived_at: 1, tabs: [{ name: null, cwd: "/w", agent: "claude", session: "s1" }, { name: null, cwd: "/w", agent: "claude", session: "s2" }] }];
    sharedState.set("space-folders", { [store.key(null)]: { version: 4, list: [{ id: "f1", name: "work" }], folder_by_space: {}, archive } });

    const folderItem = click(folderMenuView(t, { id: "f1", machine: null, overlay: "o" }), "folder-delete");
    expect("Delete folder is red and asks", [folderItem.props.text_color, opened.at(-1)?.props], ["theme.ansi1", { deleteFolder: "f1", machine: null }]);

    const archivedItem = click(archivedMenuView(t, { id: "a1", machine: null, overlay: "o" }), "archived-delete");
    await tick();
    expect("An archived space's Delete is red, asks and keeps the entry", [archivedItem.props.text_color, opened.length, store.folders(null).archive], ["theme.ansi1", 2, archive]);

    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] }, claude: { fresh: ["claude", "--model", "opus", "--verbose"] } });
    dialog.section = "Agent commands";
    dialog.menuFor = "mine";
    expect("An agent's Delete in its menu is red", gpui.byId(gpui.byId(dialog.view(t), "agent-menu"), "agent-menu-delete").props.text_color, "theme.ansi1");

    dialog.menuFor = null;
    dialog.edit("mine", cx);
    const formDelete = gpui.byId(dialog.view(t), "agent-delete");
    expect("An agent's Delete in its form is red", [formDelete.props.text_color, formDelete.props.bg], ["theme.ansi1", "theme.raised"]);

    dialog.closeEdit();
    dialog.menuFor = "claude";
    click(gpui.byId(dialog.view(t), "agent-menu"), "agent-menu-stock", cx);
    await cx.settle();
    const ask = dialog.view(t);
    expect("Back to stock asks first and names the agent", [dialog.deleting !== null, json(CUSTOM), gpui.byId(ask, "agent-delete-ask").kids.slice(0, 2).map((/** @type {any} */ kid) => kid.kids?.[0])], [
      true, { version: 2, mine: { fresh: ["mine"] }, claude: { fresh: ["claude", "--model", "opus", "--verbose"] } },
      ['Put "claude" back to stock?', "Your own commands for it go from ~/.config/herdr-kai/agents.json, and Restore runs the built-in ones again."],
    ]);

    click(ask, "agent-delete-confirm", cx);
    await cx.settle();
    expect("Back to stock confirmed drops the user's entry", json(CUSTOM), { version: 2, mine: { fresh: ["mine"] } });
  },

  async "archived-delete"() {
    const store = await import(FOLDERS + "store.js");
    const archive = [{ id: "a1", name: null, label: "api", folder: null, archived_at: 1, tabs: [{ name: null, cwd: "/w", live: "/w", agent: "claude", session: "s1" }, { name: null, cwd: "/w", live: "/w", agent: null, session: null }] }];
    const data = { list: [], folder_by_space: {}, archive, colors: {}, version: 4 };
    sharedState.set("space-folders", { [store.key(null)]: data });
    files.set(herdr.FOLDERS_FILE, JSON.stringify(data));
    const { archivedMenuView } = await import(FOLDERS + "menus.js");
    const { DeleteDialog } = await import(FOLDERS + "dialogs.js");

    const menu = archivedMenuView(t, { id: "a1", machine: null, overlay: "m" });
    expect("An archived space's menu", gpui.text(menu), "Edit space… | Restore, resume the chat | Restore with a new chat | Delete…");

    click(menu, "archived-delete");
    expect("Delete… opens the question and closes the menu", [opened.at(-1), closed], [{ mod: "folders", kind: "dialog", width: 420, props: { deleteArchived: "a1", machine: null } }, ["m"]]);

    const dialog = new DeleteDialog({ folder: null, archived: "a1", machine: null, overlay: "q" });
    expect("The question names the space and its tabs", gpui.text(dialog.view(t)), 'Delete the archived space "api"? | It leaves the archive with its 2 tabs, and Restore can no longer bring it back. The agents\' chats stay in each agent\'s own history. | Keep the space | Delete space');
    store.folders(null).archive.push({ id: "a2", name: "web", label: "web", folder: null, archived_at: 1, tabs: [archive[0].tabs[1]] });
    const one = new DeleteDialog({ folder: null, archived: "a2", machine: null, overlay: "q2" });
    expect("A space of one tab says its tab", gpui.text(one.view(t)).includes("It leaves the archive with its tab,"), true);
    store.folders(null).archive.pop();

    const ids = () => store.folders(null).archive.map((/** @type {any} */ entry) => entry.id);
    press(dialog.view(t), "escape");
    expect("Escape keeps the space", [closed, ids()], [["m", "q"], ["a1"]]);

    press(dialog.view(t), "enter");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect("Enter deletes it", [ids(), closed], [[], ["m", "q", "q"]]);
  },

  async "folder-mark"() {
    const bar = await sidebar({ space_status: "hide" });
    const row = { w: { id: "s1", name: "acme-api", status: "blocked", tabs: [], active: false }, i: 0, g: null, tree: null, kids: 0, folder: "f1" };
    /** @param {any} root */
    const marks = (root) => [...gpui.walk(root)].filter((el) => el.kids?.includes("●") || el.props?.icon?.endsWith("spinner.svg")).length;
    const head = bar.folderHead({ id: "f1", name: "work", folded: true }, 0, null, [row], t, false, 0);
    /** @param {any} root */
    const blocked = (root) => [...gpui.walk(root)].some((el) => el.props?.bg === "theme.blocked");
    expect("space_status hide shows no state on a row, the rail or a folded folder", [marks(bar.row(row, t)), blocked(bar.row(row, t)), marks(bar.compact(row, t)), blocked(bar.compact(row, t)), marks(head)], [0, false, 0, false, 0]);
  },

  async "busy-space"() {
    const bar = await sidebar({ space_status: "bar" });
    host.agents = [{ address: "t1", space: "s1", status: "done", app: "claude-code" }];
    const row = { w: { id: "s1", name: "acme-api", status: "done", tabs: [], active: false }, i: 0, g: null, tree: null, kids: 0, folder: "f1" };
    /** @param {any} root */
    const bars = (root) => [...gpui.walk(root)].map((el) => el.props?.bg).filter((bg) => /working|done|blocked/.test(bg ?? ""));
    const before = bars(bar.row(row, t));
    sharedState.set("agents.busy", ["t1"]);
    expect("A space whose agent runs a shell after its turn shows as working", [before, bars(bar.row(row, t))], [["theme.done"], ["theme.working"]]);
    const waiting = { ...row, w: { ...row.w, status: "blocked" } };
    host.agents = [{ ...host.agents[0], status: "blocked" }];
    expect("A space waiting for you stays blocked while its agent runs a shell", bars(bar.row(waiting, t)), ["theme.blocked"]);
  },

  async "busy-old-shape"() {
    // An older build kept `agents.busy` as an object, and Herdr keeps it in shared.json over an update.
    sharedState.set("agents.busy", {});
    const bar = await sidebar({ space_status: "bar" });
    host.agents = [{ address: "t1", space: "s1", status: "done", app: "claude-code" }];
    const row = { w: { id: "s1", name: "acme-api", status: "done", tabs: [], active: false }, i: 0, g: null, tree: null, kids: 0, folder: "f1" };
    /** @param {any} root */
    const bars = (root) => [...gpui.walk(root)].map((el) => el.props?.bg).filter((bg) => /working|done|blocked/.test(bg ?? ""));
    expect("A space row draws with an object left in agents.busy, its agent not taken as busy", bars(bar.row(row, t)), ["theme.done"]);
    const { root } = await agentList([agent(0, "idle")]);
    expect("The agent list draws with an object left in agents.busy", gpui.text(root).includes("Idle"), true);
    sharedState.set("agents.busy", []);
  },

  async "stats-counts"() {
    sharedState.set("agents.busy", ["t2"]);
    await agentList([agent(0, "blocked"), agent(1, "working"), agent(2, "idle"), agent(3, "idle", "s2", "acme-api")]);
    expect("The counts go out by section and by space id, two spaces of one name apart", sharedState.get("agents.stats"),
      { total: 4, sections: { 4: 1, 2: 1, 1.5: 1, 1: 1 }, spaces: [["acme-api", 3], ["acme-api", 1]] });
  },

  async "stats-ring"() {
    const { root } = await agentList([agent(0, "blocked"), ...Array.from({ length: 19 }, (_, i) => agent(i + 1, "working"))]);
    const drawn = arcs(gpui.byId(root, "ag-stats"));
    expect("One agent that needs you among twenty keeps a visible arc", [drawn.length, drawn[0][0], drawn[0][1] >= 26], [2, "theme.blocked", true]);
    /** @param {string[]} point */
    const degrees = ([x, y]) => Math.round((Math.atan2(parseFloat(y) - 50, parseFloat(x) - 50) * 180) / Math.PI + 450) % 360;
    const paths = [...gpui.walk(gpui.byId(root, "ag-stats"))].filter((el) => el.kind === "path").map((el) => el.props.path);
    expect("Each arc starts where the one before ended, past a gap, and the long one takes the long way", paths.map((path) => [degrees(path.from), path.arcs[0].large]), [[5, false], [55, true]]);
    const whole = [...gpui.walk((await agentList([agent(0, "working")])).root)].filter((el) => el.kind === "path");
    expect("One section draws a whole ring as two half arcs", whole.map((el) => el.props.path.arcs.length), [2]);
    click(root, "ag-stats");
    expect("A click on the ring opens the stats popup", opened.at(-1)?.props, { statsMenu: true });
  },

  async "stats-popup"() {
    // Space `s<n>` holds n + 1 agents, so the busiest come last in the list.
    await agentList(Array.from({ length: 10 }, (_, i) => Array.from({ length: i + 1 }, (_, j) => agent(i * 100 + j, i === 9 && j === 0 ? "blocked" : "working", `s${i}`, `space-${i}`))).flat());
    const shown = gpui.text((await agentList([], { statsMenu: true })).root);
    expect("The popup shows the total, the sections, the busiest spaces and the rest in one row", shown, [
      "55 | agents | Needs you | 1 | 2% | Working | 54 | 98% | By space",
      ...[9, 8, 7, 6, 5, 4, 3, 2].map((i) => `space-${i} | ${i + 1} | ${Math.round((100 * (i + 1)) / 55)}%`),
      "2 more spaces | 3 | 5%",
    ].join(" | "));
  },

  async "stats-hidden"() {
    files.set(SETTINGS, JSON.stringify({ version: 2, agent_stats: "hide" }));
    const { root } = await agentList([agent(0, "working")]);
    expect("With `agent_stats` at hide, the heading has no ring", gpui.byId(root, "ag-stats"), null);
  },

  async "stats-edges"() {
    const { root } = await agentList([agent(0, "unknown", "s1", "")]);
    expect("One agent of an unknown state in a nameless space", [gpui.text(gpui.byId(root, "ag-stats")), gpui.text((await agentList([], { statsMenu: true })).root)], ["1", "1 | agent | Idle | 1 | 100% | By space | No name | 1 | 100%"]);
    await agentList(Array.from({ length: 9 }, (_, i) => agent(i, "idle", `s${i}`, `space-${i}`)));
    expect("A ninth space reads as one space", gpui.text((await agentList([], { statsMenu: true })).root).endsWith("1 more space | 1 | 11%"), true);
    expect("No agents, no ring", gpui.byId((await agentList([])).root, "ag-stats"), null);
    const { default: Agents } = await import("../mods/agent-list/main.js");
    const cx = gpui.context();
    /** @type {number[]} */
    const every = [];
    cx.timer.every = (/** @type {number} */ ms) => { every.push(ms); return { cancel() {} }; };
    host.props = { statsMenu: true };
    Object.create(Agents.prototype).init({}, cx);
    expect("The popup starts none of the list's timers", every, []);
  },

  async "stats-tree"() {
    host.terminals = [{ address: "t0", state: "live", status: "working" }, { address: "t1", parent: "t0", state: "live", status: "blocked" }];
    const { root } = await agentList([agent(0, "working"), agent(1, "blocked")]);
    expect("A sub-agent counts with its parent, once", sharedState.get("agents.stats"), { total: 1, sections: { 4: 1 }, spaces: [["acme-api", 1]] });
    expect("The button says one agent", gpui.byId(root, "ag-stats").props.accessibility_label, "1 agent");
    host.terminals = [];
    expect("Idle has its own colour", arcs(gpui.byId((await agentList([agent(0, "blocked"), agent(1, "idle")])).root, "ag-stats")).map(([colour]) => colour), ["theme.blocked", "theme.idle"]);
  },

  async "stats-setting"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    const { readSettings } = await import("../mods/agent-list/handoff.js");
    await agentList([]);
    const cx = gpui.context();
    /** @type {Record<number, (cx: any) => void>} */
    const every = {};
    cx.timer.every = (/** @type {number} */ ms, /** @type {(cx: any) => void} */ fn) => { every[ms] ??= fn; return { cancel() {} }; };
    host.props = {};
    const view = Object.create(Agents.prototype);
    view.init({}, cx);
    view.statsShown = "show";
    every[3000](cx);
    const still = cx.notified;
    files.set(SETTINGS, JSON.stringify({ version: 2, agent_stats: "hide" }));
    await readSettings();
    every[3000](cx);
    expect("A changed `agent_stats` redraws the list on the next 3 second tick, an unchanged one does not", [still, cx.notified], [0, 1]);
  },

  async "busy-shared"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    host.agents = [{ address: "t1", space: "s1", status: "done", app: "claude-code" }, { address: "t2", space: "s1", status: "done", app: "claude-code" }];
    hooks.hc = (args) => ({ code: 0, stdout: `> done\n${"─".repeat(20)}\n⏵⏵ auto mode on${args[1] === "t1" ? " · 1 shell" : ""}\n`, stderr: "" });
    const list = Object.create(Agents.prototype);
    Object.assign(list, { background: {}, workflows: {} });
    const cx = gpui.context();
    list.readBackground(cx);
    await cx.settle();
    expect("The agent list shares which agents still run something", sharedState.get("agents.busy"), ["t1"]);
  },

  async "escape-revert"() {
    files.set(SETTINGS, `${JSON.stringify({ version: 2, finish_wait: 3, recovery_wait: 60 })}\n`);
    const { readSettings, setting } = await import(FOLDERS + "handoff.js");
    const { dialog, cx } = await settingsDialog();
    files.set(SETTINGS, `${JSON.stringify({ version: 2, finish_wait: 7, recovery_wait: 90 })}\n`);
    await readSettings();
    expect("A hand edit is read while the fields keep what they show", [setting("finish_wait"), setting("recovery_wait"), dialog.numbers.finish_wait.value(), dialog.numbers.recovery_wait.value()], [7, 90, "3", "60"]);

    press(dialog.view(t), "escape", cx);
    await cx.settle();
    expect("Escape writes back nothing the person did not type", [closed, json(SETTINGS), dialog.settingProblems], [["ov"], { version: 2, finish_wait: 7, recovery_wait: 90 }, {}]);
  },

  async "escape-typed"() {
    files.set(SETTINGS, `${JSON.stringify({ version: 2, finish_wait: 3, recovery_wait: 60 })}\n`);
    const { dialog, cx } = await settingsDialog();
    dialog.numbers.finish_wait.type("12", cx);
    press(dialog.view(t), "escape", cx);
    await cx.settle();
    expect("A number typed just before Escape is saved", [json(SETTINGS), dialog.settingProblems], [{ version: 2, finish_wait: 12, recovery_wait: 60 }, {}]);
  },

  async "settings-hand-edit"() {
    files.set(SETTINGS, JSON.stringify({ version: 2, finish_wait: 3 }));
    const { dialog, cx } = await settingsDialog();
    files.set(SETTINGS, JSON.stringify({ version: 2, finish_wait: 10 }));
    shift += 3500;
    const handoff = await import(FOLDERS + "handoff.js");
    handoff.setting("finish_wait");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect("A hand edit is read, the field keeps its value", [handoff.setting("finish_wait"), dialog.numbers.finish_wait.value()], [10, "3"]);

    dialog.numbers.finish_wait.emit("blur", cx);
    await cx.settle();
    expect("A click in and out of the field keeps the hand edit", json(SETTINGS), { version: 2, finish_wait: 10 });
  },

  async "every-fires"() {
    files.set(SETTINGS, JSON.stringify({ version: 2, finish_wait: 3 }));
    await stock({ claude: { fresh: ["claude"] } });
    files.set(CUSTOM, JSON.stringify({ version: 2 }));
    const { SettingsDialog } = await import(FOLDERS + "settings-dialog.js");
    const handoff = await import(FOLDERS + "handoff.js");
    const cx = gpui.context();
    /** @type {{ ms: number, fn: (cx: any) => void }[]} */
    const every = [];
    cx.timer.every = (/** @type {number} */ ms, /** @type {(cx: any) => void} */ fn) => { every.push({ ms, fn }); return { cancel() {} }; };
    const dialog = new SettingsDialog("ov", cx);
    await cx.settle();
    dialog.numbers.recovery_wait.set_value("45");
    files.set(SETTINGS, JSON.stringify({ version: 2, finish_wait: 10, recovery_wait: 90 }));
    files.set(CUSTOM, JSON.stringify({ version: 2, handmade: { fresh: ["handmade"] } }));
    await handoff.readSettings();
    for (const { fn } of every) fn(cx);
    await cx.settle();
    expect("Mod settings shows hand edits of both files, and keeps a field the person typed in", [every.map((timer) => timer.ms), dialog.numbers.finish_wait.value(), dialog.numbers.recovery_wait.value(), dialog.agents().map((/** @type {any} */ row) => row.id)], [[3000, 5000], "10", "45", ["handmade", "claude"]]);
  },

  async "empty-files"() {
    files.set(SETTINGS, "");
    files.set(CUSTOM, "");
    const { SETTINGS: SPECS } = await import(FOLDERS + "handoff.js");
    const { dialog, cx } = await settingsDialog();
    dialog.saveSetting(SPECS.find((spec) => spec.key === "space_git"), "hide", cx);
    await cx.settle();
    expect("An empty settings.json takes a setting", [files.get(SETTINGS), dialog.settingProblems.space_git], ['{\n  "version": 2,\n  "space_git": "hide"\n}\n', undefined]);

    dialog.section = "Agent commands";
    dialog.edit(null, cx);
    dialog.name.set_value("other");
    dialog.inputs.fresh.set_value("other");
    click(dialog.view(t), "agent-save", cx);
    await cx.settle();
    expect("An empty agents.json takes an agent", [json(CUSTOM), dialog.problem], [{ other: { fresh: ["other"] }, version: 2 }, null]);
  },

  async "agent-keys"() {
    const store = await import(FOLDERS + "store.js");
    const { DeleteDialog } = await import(FOLDERS + "dialogs.js");
    sharedState.set("space-folders", { [store.key(null)]: { version: 4, list: [{ id: "f1", name: "work" }], folder_by_space: {}, archive: [] } });
    const folderAsk = new DeleteDialog({ folder: "f1", archived: null, machine: null, overlay: "fq" }).view(t);
    expect("The folder question says where its spaces go", gpui.text(folderAsk), 'Delete the folder "work"? | Its spaces go where the other folders\' rules put them, and its archived spaces stay, in no folder. | Keep the folder | Delete folder');
    press(folderAsk, "escape");
    expect("Escape closes the folder question", closed, ["fq"]);

    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] } });
    dialog.section = "Agent commands";
    dialog.askDelete("mine", cx);
    expect("Delete on an agent asks", dialog.view(t).props.id, "agent-delete-ask");

    press(dialog.view(t), "escape", cx);
    expect("Escape on the agent question goes back to the list", [dialog.view(t).props.id, dialog.deleting, closed], ["settings", null, ["fq"]]);

    dialog.menuFor = "mine";
    press(dialog.view(t), "escape", cx);
    expect("Escape on the agent menu closes only the menu", [closed, dialog.menuFor], [["fq"], null]);

    dialog.edit(null, cx);
    dialog.name.set_value("other");
    dialog.inputs.fresh.set_value("other --x");
    const form = dialog.view(t);
    click(form, "agent-save", cx);
    click(form, "agent-save", cx);
    await cx.settle();
    expect("Save clicked twice writes the agent once", [json(CUSTOM), dialog.editing, dialog.problem], [{ version: 2, mine: { fresh: ["mine"] }, other: { fresh: ["other", "--x"] } }, null, null]);
  },

  async "agent-ask-setting"() {
    files.set(SETTINGS, JSON.stringify({ version: 2, folder_delete: "now" }));
    const { readSettings } = await import(FOLDERS + "handoff.js");
    await readSettings();
    const { folderMenuView } = await import(FOLDERS + "menus.js");
    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] } });
    dialog.section = "Agent commands";
    dialog.menuFor = "mine";
    const item = gpui.byId(dialog.view(t), "agent-menu-delete");
    const folderLabel = gpui.text(gpui.byId(folderMenuView(t, { id: "f1", machine: null, overlay: "o" }), "folder-delete"));
    expect("folder_delete now drops the question mark of both Deletes", [folderLabel, gpui.text(item)], ["Delete folder", "Delete"]);

    item.handlers.on_click({}, cx);
    await cx.settle();
    expect("folder_delete now deletes an agent at once", [dialog.view(t).props.id, json(CUSTOM)], ["settings", { version: 2 }]);

    const store = await import(FOLDERS + "store.js");
    const data = { list: [], folder_by_space: {}, archive: [{ id: "a1", name: null, label: "api", folder: null, archived_at: 1, tabs: [] }], colors: {}, version: 4 };
    sharedState.set("space-folders", { [store.key(null)]: data });
    files.set(herdr.FOLDERS_FILE, JSON.stringify(data));
    const { archivedMenuView } = await import(FOLDERS + "menus.js");
    const menu = archivedMenuView(t, { id: "a1", machine: null, overlay: "m" });
    const label = gpui.text(gpui.byId(menu, "archived-delete"));
    click(menu, "archived-delete");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect("folder_delete now deletes an archived space at once", [label, opened, store.folders(null).archive], ["Delete", [], []]);
  },

  async "hand-edit"() {
    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] } });
    dialog.section = "Agent commands";
    await dialog.openFolder(cx);
    await cx.settle();
    files.set(CUSTOM, JSON.stringify({ version: 2, mine: { fresh: ["mine"] }, handmade: { fresh: ["handmade"] } }));
    shift += 6000;
    dialog.view(t);
    await cx.settle();
    dialog.edit("mine", cx);
    dialog.inputs.fresh.set_value("mine --fast");
    click(dialog.view(t), "agent-save", cx);
    await cx.settle();
    expect("A Save after a hand edit keeps the edit", [dialog.problem, json(CUSTOM)], [null, { version: 2, mine: { fresh: ["mine", "--fast"] }, handmade: { fresh: ["handmade"] } }]);
  },

  async "save-then-delete"() {
    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] }, gone: { fresh: ["gone"] } });
    dialog.section = "Agent commands";
    dialog.edit("mine", cx);
    dialog.inputs.fresh.set_value("mine --x");
    click(dialog.view(t), "agent-save", cx);
    dialog.askDelete("gone", cx);
    click(dialog.view(t), "agent-delete-confirm", cx);
    await cx.settle();
    expect("A delete confirmed while a Save writes is done too", [json(CUSTOM), dialog.problem, dialog.view(t).props.id], [{ version: 2, mine: { fresh: ["mine", "--x"] } }, null, "settings"]);
  },

  async "edit-stale-own"() {
    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] } });
    dialog.section = "Agent commands";
    dialog.edit("mine", cx);
    files.set(CUSTOM, JSON.stringify({ version: 2, mine: { fresh: ["mine"], find: { run: "ls ~/.mine", session: "id" } } }));
    dialog.inputs.fresh.set_value("mine --fast");
    click(dialog.view(t), "agent-save", cx);
    await cx.settle();
    expect("A Save keeps a find added by hand meanwhile", [dialog.problem, json(CUSTOM)], [null, { version: 2, mine: { find: { run: "ls ~/.mine", session: "id" }, fresh: ["mine", "--fast"] } }]);
  },

  async "add-same-name"() {
    const { dialog, cx } = await settingsDialog({ version: 2 });
    dialog.section = "Agent commands";
    dialog.edit(null, cx);
    const hand = { version: 2, mine: { fresh: ["mine", "--hand"], find: { run: "ls ~/.mine", session: "id" } } };
    files.set(CUSTOM, JSON.stringify(hand));
    dialog.name.set_value("mine");
    dialog.inputs.fresh.set_value("mine");
    click(dialog.view(t), "agent-save", cx);
    await cx.settle();
    expect("A new agent named as one added by hand is refused", [dialog.problem, json(CUSTOM)], ["mine is already in the list; pick it there.", hand]);
  },

  async "double-save-new"() {
    for (const alias of [false, true]) {
      const { dialog, cx } = await settingsDialog({ version: 2 });
      dialog.section = "Agent commands";
      dialog.edit(null, cx, alias);
      dialog.name.set_value("mine");
      if (!alias) {
        dialog.inputs.fresh.set_value("mine --a");
        dialog.inputs.resume.set_value("mine -r {session}");
      }
      click(dialog.view(t), "agent-save", cx);
      click(dialog.view(t), "agent-save", cx);
      await cx.settle();
      const mine = alias ? { type: "claude" } : { fresh: ["mine", "--a"], resume: ["mine", "-r", "{session}"] };
      expect(`Save clicked twice on a new ${alias ? "alias" : "agent"}`, [dialog.problem, dialog.editing, json(CUSTOM)], [null, null, { version: 2, mine }]);
    }
  },

  async "broken-find"() {
    const broken = { version: 2, mine: { fresh: ["mine"], find: { run: "ls ~/.mine" } } };
    for (const when of ["before", "while"]) {
      const { dialog, cx } = await settingsDialog(when === "before" ? broken : { version: 2, mine: { fresh: ["mine"] } });
      dialog.section = "Agent commands";
      dialog.edit("mine", cx);
      files.set(CUSTOM, JSON.stringify(broken));
      dialog.inputs.fresh.set_value("mine --fast");
      click(dialog.view(t), "agent-save", cx);
      await cx.settle();
      expect(`A find broken by hand ${when} the form opened is named, and nothing saved`, [dialog.problem, json(CUSTOM)], ["The lookup (find) stored for mine in agents.json is not valid; fix it in the file, which Open the folder shows.", broken]);
    }
  },

  async "version-name"() {
    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] } });
    dialog.section = "Agent commands";
    dialog.edit(null, cx);
    dialog.name.set_value("version");
    dialog.inputs.fresh.set_value("version");
    click(dialog.view(t), "agent-save", cx);
    await cx.settle();
    expect("An agent named version is refused and the file kept", [dialog.problem, json(CUSTOM)], ["version is the file's own key; pick another name.", { version: 2, mine: { fresh: ["mine"] } }]);

    files.delete(CUSTOM);
    dialog.saveEdit(cx);
    await cx.settle();
    expect("An agent named version with no agents.json yet is refused, not lost", [dialog.problem, files.get(CUSTOM) ?? null], ["version is the file's own key; pick another name.", null]);
  },

  async "deleted-stock-agent"() {
    const { dialog, cx } = await settingsDialog({ version: 2, claude: null });
    dialog.section = "Agent commands";
    const list = dialog.view(t);
    const row = gpui.byId(list, "agent-claude");
    dialog.askDelete("claude", cx);
    expect("A deleted stock agent shows tagged, and Back to stock says what it brings back", [row && gpui.text(row), row?.props.tooltip, gpui.text(dialog.view(t))], ["claude | Deleted", "Not used by Restore", 'Put "claude" back to stock? | It goes back among the built-in agents, and Restore runs its built-in commands again. | Keep my changes | Back to stock']);
  },

  async "section-problem"() {
    const { dialog, cx } = await settingsDialog({ version: 2 });
    dialog.section = "Agent commands";
    dialog.edit(null, cx);
    dialog.saveEdit(cx);
    const inForm = dialog.problem;
    click(dialog.view(t), "agent-cancel", cx);
    dialog.problem = "left over";
    click(dialog.view(t), "section-Agents", cx);
    click(dialog.view(t), "section-Agent commands", cx);
    expect("A note left in the list goes when the section changes", [inForm !== null, dialog.problem], [true, null]);
  },

  async "search"() {
    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] } });
    dialog.section = "Agent commands";
    dialog.search.set_value("zzz");
    const none = gpui.text(dialog.view(t));
    dialog.search.set_value("cla");
    const rows = [...gpui.walk(dialog.view(t))].map((el) => el.props?.id).filter((id) => /^agent-[a-z]/.test(id ?? "") && !id.startsWith("agent-popup"));
    expect("Search filters the list, unfolds Not installed and says when nothing matches", [none.includes('No agent matches "zzz".'), rows], [true, ["agent-claude"]]);
    const missing = gpui.byId(dialog.view(t), "agents-missing");
    expect("While searching, the Not installed heading takes no click and shows no chevron", [missing.handlers.on_click ?? null, [...gpui.walk(missing)].some((el) => el.props?.icon?.includes("chevron"))], [null, false]);
  },

  async "form-keys"() {
    const { dialog, cx } = await settingsDialog({ version: 2 });
    dialog.section = "Agent commands";
    dialog.edit(null, cx);
    dialog.name.set_value("mine");
    dialog.inputs.fresh.set_value("mine");
    press(dialog.view(t), "enter", cx);
    await cx.settle();
    const saved = json(CUSTOM);
    dialog.edit("mine", cx);
    press(dialog.view(t), "escape", cx);
    expect("Enter saves the agent form and Escape leaves it", [saved, dialog.editing, closed], [{ version: 2, mine: { fresh: ["mine"] } }, null, []]);
  },

  async "typing-pause"() {
    files.set(SETTINGS, JSON.stringify({ version: 2, finish_wait: 3 }));
    const { dialog, cx } = await settingsDialog();
    const field = dialog.numbers.finish_wait;
    field.type("", cx);
    cx.fireTimers();
    await cx.settle();
    const cleared = [dialog.settingProblems.finish_wait, json(SETTINGS).finish_wait];
    field.type("3.50", cx);
    cx.fireTimers();
    await cx.settle();
    expect("A field cleared to type anew shows no note, and the typed number is saved with the field left as typed", [cleared, json(SETTINGS).finish_wait, field.value(), dialog.settingProblems.finish_wait], [[undefined, 3], 3.5, "3.50", undefined]);
  },

  async "installed-tag"() {
    host.known = [{ key: "claude", name: "claude", installed: true }];
    const { dialog } = await settingsDialog({ version: 2, claude: { fresh: ["claude", "--x"] } });
    dialog.section = "Agent commands";
    const row = gpui.byId(dialog.view(t), "agent-claude");
    expect("An installed agent you changed is tagged installed", gpui.text(row), "claude | installed | Changed");
  },

  async "saved-folds"() {
    /** @type {Map<string, string>} */
    const stored = new Map();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (/** @type {string} */ key) => stored.get(key) ?? null, setItem: (/** @type {string} */ key, /** @type {string} */ value) => stored.set(key, value) } });
    const store = await import(FOLDERS + "store.js");
    sharedState.set("space-folders", { [store.key(null)]: { version: 4, list: [], folder_by_space: {}, archive: [{ id: "a1", name: null, label: "api", folder: null, archived_at: 1, tabs: [] }] } });
    const bar = await sidebar({});
    Object.assign(bar, { machines: [], folded: new Set(), openArchives: new Set() });
    const cx = gpui.context();
    click(gpui.div().children(bar.machineSection(null, [], t, false)), "machine-local", cx);
    click(gpui.div().children(bar.archived(null, null, [], t, false)), "archive-/", cx);
    expect("A folded machine and an opened archive are saved for the next start", [stored.get("machines.folded"), stored.get("archive.open")], ["[null]", '["/"]']);
  },

  "write-refused": () => writeNotes("refused"),
  "write-broken": () => writeNotes("broken"),

  async "broken-agents-list"() {
    const { dialog } = await settingsDialog('{ "version": 2, "mine": { "fresh": ["mine"] }, }');
    dialog.section = "Agent commands";
    const view = dialog.view(t);
    const rows = [...gpui.walk(view)].map((el) => el.props?.id).filter((id) => /^agents?-/.test(id ?? ""));
    const text = gpui.text(gpui.byId(view, "settings"));
    expect("A broken agents.json shows the built-in agents and says why, with no toast", [rows, text.includes("~/.config/herdr-kai/agents.json: it is not valid JSON:"), text.includes("Only the built-in agents show, and nothing is saved until it is fixed."), notified], [
      ["agents-list", "agents-missing", "agents-built-in", "agents-folder", "agents-alias", "agents-add"], true, true, [],
    ]);
  },

  async "agents-toast"() {
    await stock({ claude: { fresh: ["claude"] } });
    files.set(CUSTOM, '[]');
    const { agentTable } = await import(FOLDERS + "agents.js");
    await agentTable();
    expect("A broken agents file says which, why and what still works", notified, [
      { title: "Agents file not used", body: "~/.config/herdr-kai/agents.json: it is not an object of agents. Until it is fixed, only the built-in agents are used.", level: "error" },
    ]);
  },

  async "broken-settings-view"() {
    files.set(SETTINGS, '{ "version": 2, "finish_wait": 30, }');
    const { dialog } = await settingsDialog();
    const text = gpui.text(dialog.view(t));
    expect("A broken settings.json shows the defaults and says why", [dialog.numbers.finish_wait.value(), dialog.settingProblems, text.includes("~/.config/herdr-kai/settings.json: it is not valid JSON:")], ["3", {}, true]);
  },

  async "finish-wait-long"() {
    const alerts = await finishAlerts({ finish_wait: 120 });
    const start = alerts.now();
    alerts.finish("t1");
    await alerts.advance(start + 10_000);
    alerts.finish("t1");
    await alerts.advance(start + 75_000);
    alerts.finish("t2");
    await alerts.advance(start + 400_000);
    expect("finish_wait past the 60 s list rings each agent once", [alerts.listRead("finish_wait"), notified.map((toast) => toast.title), alerts.verdicts()], [
      120, ["t1 finished", "t2 finished"], [["o1", "dropped", "a later finish"], ["o2", "rung", null], ["o3", "rung", null]],
    ]);
  },

  async "finish-wait-lowered"() {
    const alerts = await finishAlerts({ finish_wait: 120 });
    const start = alerts.now();
    alerts.finish("t1");
    await alerts.advance(start + 5_000);
    files.set(SETTINGS, JSON.stringify({ version: 2, finish_wait: 3, finish_toast: "always" }));
    await alerts.reread();
    await alerts.advance(start + 10_000);
    alerts.finish("t1");
    await alerts.advance(start + 75_000);
    alerts.finish("t2");
    await alerts.advance(start + 400_000);
    expect("A finish waiting on an old, longer finish_wait rings no second time", [notified.map((toast) => toast.title), alerts.verdicts()], [
      ["t1 finished", "t2 finished"], [["o2", "rung", null], ["o3", "rung", null], ["o1", "dropped", "a later finish"]],
    ]);
  },

  async "old-entry"() {
    sharedState.set("agents.finishes", [{ id: "old", at: 1_000_000 - 10_000, note: { title: "t9 finished", action: { name: "agent.focus", args: { terminal: "t9" } } } }]);
    const alerts = await finishAlerts({ finish_wait: 3 });
    host.agents = [{ address: "t1", status: "done" }];
    const listed = () => /** @type {any[]} */ (sharedState.get("agents.finishes")).map((entry) => [entry.id, entry.wait]);
    const start = alerts.now();
    alerts.finish("t1");
    const first = listed();
    await alerts.advance(start + 2_000);
    alerts.finish("t1");
    const second = listed();
    await alerts.advance(start + 30_000);
    expect("A finish list entry of 1.5.0 is pruned and breaks nothing", [first, second, notified.map((toast) => toast.title), alerts.verdicts()], [
      [["o1", 3000]], [["o1", 3000], ["o2", 3000]], ["t1 finished"], [["o1", "dropped", "a later finish"], ["o2", "rung", null]],
    ]);
  },

  async "finish-toast"() {
    const { FinishAlerts } = await import("../mods/agent-list/finish.js");
    const list = await import("../mods/agent-list/handoff.js");
    /** @type {Record<string, number[]>} */
    const toasts = {};
    for (const when of ["always", "background", "never"]) {
      for (const active of [true, false]) {
        files.set(SETTINGS, JSON.stringify({ version: 2, finish_toast: when }));
        await list.readSettings();
        host.active = active;
        const before = notified.length;
        new FinishAlerts().ring({ overlay: "o", title: "t1 finished" });
        (toasts[when] ??= []).push(notified.length - before);
      }
    }
    expect("finish_toast, the window active and then not", toasts, { always: [1, 1], background: [0, 1], never: [0, 0] });
  },

  async "second-account"() {
    if (process.platform !== "linux") return;

    // `claudec() ( CLAUDE_CONFIG_DIR=... claude "$@"; true )`: a subshell in front, the agent its only child.
    const { found, argv, home } = await agentUnder((home) => `bash -c 'f() ( CLAUDE_CONFIG_DIR="$0/acct" sleep 30; true ); f' '${home}'`, "acct");
    expect("A chat under a shell function setting CLAUDE_CONFIG_DIR is found in that directory", found, { agent: "claude", session: "chat-1", cwd: "/w", guessed: false, shell: process.pid, env: { CLAUDE_CONFIG_DIR: `${home}/acct` } });
    expect("It is resumed with that directory", argv, ["env", `CLAUDE_CONFIG_DIR=${home}/acct`, "claude", "--resume", "chat-1"]);
  },

  async "hidden-foreground"() {
    if (process.platform !== "linux") return;

    const { found } = await agentUnder((home) => `bash -c 'f() ( CODEX_HOME="$0/codex" sleep 30; true ); f; true' '${home}'`, "codex", { app: "codex", hidden: true });
    expect("With no foreground named, the agent under the terminal shell's only child gives its values", found?.env?.CODEX_HOME?.endsWith("/codex"), true);
  },

  async "shell-in-front"() {
    if (process.platform !== "linux") return;

    // Herdr naming the terminal's own shell in front means no agent runs there; a job it left running below is not one.
    const { found } = await agentUnder((home) => `bash -c 'f() ( CLAUDE_CONFIG_DIR="$0/acct" sleep 30; true ); f; true' '${home}'`, "acct", { shellInFront: true });
    expect("With the terminal shell in front, the walk stops there and never reads a job below it", found?.env, { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null });
  },

  async "no-proc"() {
    const { agentSession } = await import(FOLDERS + "sessions.js");
    const { agentTable, chatArgv, startArgv } = await import(FOLDERS + "agents.js");
    // Off Linux there is no `/proc/<pid>/environ`: the process walk prints the agent's pid and nothing more.
    const asks = hooks.exec;
    hooks.exec = (command, args) => (command === "sh" && args[1].startsWith("pid=$1") ? { code: 0, stdout: "6\n", stderr: "" } : asks?.(command, args) ?? null);
    hooks.hc = () => ({ code: 0, stdout: JSON.stringify({ pid: 5, foreground: { pid: 6, name: "claude", argv: ["claude"], cwd: "/w" }, cwd: "/w", title: "x", status: { app: "claude-code" } }), stderr: "" });
    const found = await agentSession(null, "t1");
    const claude = (await agentTable()).claude;
    expect("With no values read, nothing is stored and Restore starts the agent as it is", [found && "env" in found, startArgv("bash", /** @type {string[]} */ (chatArgv(claude, "chat-1")), found?.env, claude.env ?? [])], [false, ["claude", "--resume", "chat-1"]]);
  },

  async "env-no-find"() {
    const { agentSession } = await import(FOLDERS + "sessions.js");
    const { restore } = await import(FOLDERS + "restore.js");
    files.set(CUSTOM, JSON.stringify({ version: 2, mine: { fresh: ["mine"], continue: ["mine", "-c"], env: ["MINE_HOME"] } }));
    const asks = hooks.exec;
    hooks.exec = (command, args) => (command === "sh" && args[1].startsWith("pid=$1") ? { code: 0, stdout: "6\n-\nMINE_HOME=/m c\n", stderr: "" } : command === "sh" && args[1].includes("SHELL") ? { code: 0, stdout: "bash", stderr: "" } : asks?.(command, args) ?? null);
    hooks.hc = () => ({ code: 0, stdout: JSON.stringify({ pid: 5, foreground: { pid: 6, name: "mine", argv: ["mine"], cwd: "/w" }, cwd: "/w", title: "x", status: { app: "mine" } }), stderr: "" });
    const found = await agentSession(null, "t1");
    const entry = { id: "a1", name: null, label: "s", folder: null, archived_at: 0, restore: null, color: null, pin: null, tabs: [{ name: null, cwd: "/w", live: "/w", agent: "mine", session: null, env: found?.env }] };
    await restore(null, entry, "resume");
    expect("An agent with env and no find has its values read, and Restore continues its chat with them", [found?.env, /** @type {any} */ (actions.at(-1)?.[1])?.argv], [{ MINE_HOME: "/m c" }, ["eval", "MINE_HOME='/m c' mine -c"]]);
  },

  async "restore-env"() {
    const { restore } = await import(FOLDERS + "restore.js");
    // A key that is none of the agent's `env` names, as a hand edit could add, is never run.
    const env = { CLAUDE_CONFIG_DIR: "/home/u/.claude c", "X=1; touch RAN; Y": "v" };
    const entry = { id: "a1", name: null, label: "s", folder: null, archived_at: 0, restore: null, color: null, pin: null, tabs: [
      { name: null, cwd: "/w", live: "/w", agent: "claude", session: "chat-1", env },
      { name: null, cwd: "/w", live: "/w", agent: "opencode", session: "ses-1", env: { XDG_DATA_HOME: null, OPENCODE_CONFIG_DIR: null } },
    ] };
    const started = [];
    for (const mode of ["resume", "new"]) {
      await restore(null, entry, mode);
      started.push(/** @type {any} */ (actions.at(-1)?.[1]).argv, /** @type {any} */ (sharedState.get("space-folders.new")).tabs[0].argv);
    }
    expect("Restore starts each chat with its agent's values, the names it lacked unset, and no other key", started, [
      ["env", "CLAUDE_CONFIG_DIR=/home/u/.claude c", "claude", "--resume", "chat-1"], ["env", "-u", "XDG_DATA_HOME", "-u", "OPENCODE_CONFIG_DIR", "opencode", "--session", "ses-1"],
      ["env", "CLAUDE_CONFIG_DIR=/home/u/.claude c", "claude"], ["env", "-u", "XDG_DATA_HOME", "-u", "OPENCODE_CONFIG_DIR", "opencode"],
    ]);
  },

  async "recovery-line"() {
    const { typedLine } = await import(FOLDERS + "recovery.js");
    /** @param {Record<string, string | null>} env */
    const typed = (env) => {
      const line = typedLine("bash", "/", env, ["CLAUDE_CONFIG_DIR"], ["claude", "--resume", "chat-1"]);
      const script = `shopt -s expand_aliases; claude() { echo "function \${CLAUDE_CONFIG_DIR-unset} $*"; }; alias claude='claude via-alias'\neval "$0"; echo "after \${CLAUDE_CONFIG_DIR-unset}"`;
      const shell = spawnSync("bash", ["-c", script, line], { encoding: "utf8", env: { ...process.env, CLAUDE_CONFIG_DIR: "/herdr" } });
      return [line, shell.stdout.trim()];
    };
    expect("Recovery types the values in front, so an alias and a function of the agent's name still run", typed({ CLAUDE_CONFIG_DIR: "/acct c" }), ["cd -- '/' && CLAUDE_CONFIG_DIR='/acct c' claude --resume chat-1", "function /acct c via-alias --resume chat-1\nafter /herdr"]);
    expect("Recovery unsets a name the agent lacked for the agent alone, so the shell keeps its own value", typed({ CLAUDE_CONFIG_DIR: null }), ["cd -- '/' && (unset CLAUDE_CONFIG_DIR; claude --resume chat-1)", "function unset via-alias --resume chat-1\nafter /herdr"]);
    expect("A key that is none of the agent's names is never typed", typedLine("bash", "/w", { "A=1; echo RAN; B": "v" }, ["CLAUDE_CONFIG_DIR"], ["claude"]), "cd -- '/w' && claude");
    expect("fish starts it through env", typedLine("fish", "/", { CLAUDE_CONFIG_DIR: null }, ["CLAUDE_CONFIG_DIR"], ["claude"]), "cd -- '/' && env -u CLAUDE_CONFIG_DIR claude");
  },

  async "restore-eval"() {
    const { restore } = await import(FOLDERS + "restore.js");
    const asks = hooks.exec;
    hooks.exec = (command, args) => (command === "sh" && args[1].includes("SHELL") ? { code: 0, stdout: "bash", stderr: "" } : asks?.(command, args) ?? null);
    /** @param {Record<string, string | null>} env */
    const started = async (env) => {
      await restore(null, { id: "a1", name: null, label: "s", folder: null, archived_at: 0, tabs: [{ name: null, cwd: "/w", live: "/w", agent: "claude", session: "chat-1", env }] }, "resume");
      const argv = /** @type {any} */ (actions.at(-1)?.[1]).argv;
      // Herdr's `bash -ic '"$@"; exec "$0" -i' bash <argv>`, with a function of the agent's name from `~/.bashrc`.
      const script = 'claude() { echo "function ${CLAUDE_CONFIG_DIR-unset} $*"; }; "$@"; echo "after ${CLAUDE_CONFIG_DIR-unset}"';
      const shell = spawnSync("bash", ["-c", script, "bash", ...argv], { encoding: "utf8", env: { ...process.env, CLAUDE_CONFIG_DIR: "/herdr" } });
      return [argv, shell.stdout.trim()];
    };
    expect("Restore under bash keeps a function of the agent's name, with the chat's values", [await started({ CLAUDE_CONFIG_DIR: "/acct c" }), await started({ CLAUDE_CONFIG_DIR: null })], [
      [["eval", "CLAUDE_CONFIG_DIR='/acct c' claude --resume chat-1"], "function /acct c --resume chat-1\nafter /herdr"],
      [["eval", "(unset CLAUDE_CONFIG_DIR; claude --resume chat-1)"], "function unset --resume chat-1\nafter /herdr"],
    ]);
    // A tab archived with no values (off Linux, or by 1.5.0) starts as it was; a value with a quote goes through `env`.
    expect("Restore leaves a tab with no values alone, and starts a quoted value through env", [(await started({}))[0], (await started({ CLAUDE_CONFIG_DIR: "/it's" }))[0]], [
      ["claude", "--resume", "chat-1"], ["env", "CLAUDE_CONFIG_DIR=/it's", "claude", "--resume", "chat-1"],
    ]);
  },

  async "recovery-env"() {
    const { LABEL, keepChats } = await import(FOLDERS + "recovery.js");
    /** @type {string[][]} */
    const sent = [];
    /**
     * @param {string} address
     * @param {Record<string, string | null>} env
     */
    const recover = async (address, env) => {
      const labels = { [LABEL]: JSON.stringify({ agent: "claude", session: "chat-1", folder: "/w", shell: 1, env }) };
      // A new shell, pid 2, where the label's chat ran in pid 1.
      const info = { address, state: "live", labels, pid: 2, foreground: { pid: 2, name: "bash" } };
      hooks.hc = (args) => {
        if (args[0] === "send") sent.push(args);
        return { code: 0, stdout: args[0] === "get" ? JSON.stringify(info) : "", stderr: "" };
      };
      await keepChats([/** @type {any} */ (info)], []);
      await tick();
      shift += 3500;
      await keepChats([/** @type {any} */ (info)], []);
      await tick();
    };
    await recover("t1", { CLAUDE_CONFIG_DIR: "/acct c" });
    await recover("t2", { CLAUDE_CONFIG_DIR: "/it's" });
    expect("Recovery types the label's values, and refuses one holding a quote", [sent, notified.map((/** @type {any} */ toast) => toast.body)], [
      [["send", "t1", "cd -- '/w' && CLAUDE_CONFIG_DIR='/acct c' claude --resume chat-1"]], [`"CLAUDE_CONFIG_DIR=/it's" holds a quote, a backslash or a control character.`],
    ]);
  },

  async "archive-env"() {
    const store = await import(FOLDERS + "store.js");
    const data = { list: [], folder_by_space: {}, archive: [], colors: {}, version: 4 };
    sharedState.set("space-folders", { [store.key(null)]: data });
    files.set(herdr.FOLDERS_FILE, JSON.stringify(data));
    const { archive } = await import(FOLDERS + "archive.js");
    hooks.hc = () => ({ code: 0, stdout: JSON.stringify({ pid: 5, foreground: { pid: 6, name: "claude", argv: ["claude"], cwd: "/w" }, cwd: "/w", title: "x", status: { app: "claude-code" } }), stderr: "" });
    const asks = hooks.exec;
    let chat = "";
    // The agent's process holds a value with `=` in it; the lookup prints `chat` as its sessions file.
    hooks.exec = (command, args) => (command === "sh" && args[1].includes("/proc/") ? { code: 0, stdout: "6\n-\nCLAUDE_CONFIG_DIR=/acct=c\n", stderr: "" } : command === "env" ? { code: 0, stdout: chat, stderr: "" } : asks?.(command, args) ?? null);
    host.agents = [{ address: "t1", space: "s1", tab: "c1", status: "idle", app: "claude-code" }];
    const space = { id: "s1", name: "api", named: false, machine: null, folder: "/w", tabs: [{ id: "c1", name: "t", named: false }] };
    await archive(/** @type {any} */ (space), null);
    chat = JSON.stringify({ sessionId: "chat-1", cwd: "/w" });
    await archive(/** @type {any} */ (space), null);
    // A guessed chat with the terminal's label of the same agent takes the label's chat and values.
    chat = "";
    host.terminals = [{ address: "t1", labels: { "folders.chat": JSON.stringify({ agent: "claude", session: "chat-2", folder: "/w", shell: 5, env: { CLAUDE_CONFIG_DIR: "/label" } }) } }];
    await archive(/** @type {any} */ (space), null);
    const tabs = store.folders(null).archive.map((/** @type {any} */ entry) => entry.tabs[0]);
    expect("An archived tab keeps the agent's values, a guessed one's and a label's too", tabs.map((/** @type {any} */ tab) => [tab.session, tab.env]), [
      [null, { CLAUDE_CONFIG_DIR: "/acct=c" }], ["chat-1", { CLAUDE_CONFIG_DIR: "/acct=c" }], ["chat-2", { CLAUDE_CONFIG_DIR: "/label" }],
    ]);
  },

  async "label-env"() {
    const { LABEL, keepChats } = await import(FOLDERS + "recovery.js");
    const info = { address: "t1", state: "live", pid: 5, turn: 1, labels: {}, report: { app: "claude-code" }, foreground: { pid: 6, name: "claude", argv: ["claude"], cwd: "/w" }, cwd: "/w", title: "x", status: { app: "claude-code" } };
    /** @type {string[][]} */
    const labelled = [];
    hooks.hc = (args) => {
      if (args[0] === "label") labelled.push(args);
      return { code: 0, stdout: args[0] === "get" ? JSON.stringify(info) : "", stderr: "" };
    };
    const asks = hooks.exec;
    hooks.exec = (command, args) => (command === "sh" && args[1].includes("/proc/") ? { code: 0, stdout: "6\n-\nCLAUDE_CONFIG_DIR=/acct\n", stderr: "" } : command === "env" && args.includes("sh") ? { code: 0, stdout: JSON.stringify({ sessionId: "chat-1", cwd: "/w" }), stderr: "" } : asks?.(command, args) ?? null);
    await keepChats([/** @type {any} */ (info)], [/** @type {any} */ ({ address: "t1", title: "x" })]);
    await tick();
    const chat = JSON.parse(labelled[0]?.[2].slice(LABEL.length + 1) ?? "null");
    expect("The label keeps the chat with the agent's values", [chat?.session, chat?.env], ["chat-1", { CLAUDE_CONFIG_DIR: "/acct" }]);
  },

  async "agent-env-names"() {
    const { valid } = await import(FOLDERS + "agent-shape.js");
    expect("An env entry takes variable names only", [valid({ fresh: ["a"], env: ["CLAUDE_CONFIG_DIR"] }), valid({ fresh: ["a"], env: ["BAD-NAME"] }), valid({ fresh: ["a"], env: ["X=1"] })], [true, false, false]);
    const finding = (/** @type {unknown} */ prefix) => valid({ fresh: ["a"], find: { run: "a list", session: "id", title_prefix: prefix } });
    expect("A find's title_prefix is a string", [finding("T | "), finding(3)], [true, false]);
  },

  async "setting-fields"() {
    files.set(SETTINGS, JSON.stringify({ version: 2, finish_wait: 3 }));
    const { dialog, cx } = await settingsDialog();
    const field = dialog.numbers.finish_wait;
    click(dialog.view(t), "setting-finish_wait-10", cx);
    await cx.settle();
    const preset = [json(SETTINGS).finish_wait, field.value()];
    field.set_value("-1");
    field.emit("blur", cx);
    await cx.settle();
    const refused = [json(SETTINGS).finish_wait, dialog.settingProblems.finish_wait];
    field.set_value("7");
    field.emit("submit", cx);
    await cx.settle();
    expect("A preset click saves, a value under min is refused with a note, Enter saves a typed one", [preset, refused, json(SETTINGS).finish_wait, dialog.settingProblems.finish_wait], [
      [10, "10"], [10, "A whole or decimal number of seconds, 0 or more."], 7, undefined,
    ]);
  },

  async "delete-from-form"() {
    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"] } });
    dialog.section = "Agent commands";
    dialog.edit("mine", cx);
    click(dialog.view(t), "agent-delete", cx);
    click(dialog.view(t), "agent-delete-keep", cx);
    expect("Keep on the question asked from the agent form goes back to the list", dialog.view(t).props.id, "settings");
    dialog.edit("mine", cx);
    click(dialog.view(t), "agent-delete", cx);
    click(dialog.view(t), "agent-delete-confirm", cx);
    await cx.settle();
    await cx.settle();
    expect("Delete from the agent form, confirmed, goes back to the list, which no longer shows it", [dialog.view(t).props.id, json(CUSTOM), dialog.agents().some((/** @type {any} */ agent) => agent.id === "mine")], ["settings", { version: 2 }, false]);
  },

  async "alias-form"() {
    const { dialog, cx } = await settingsDialog({ version: 2, cw: { type: "claude" } });
    dialog.section = "Agent commands";
    dialog.edit("cw", cx);
    const form = dialog.view(t);
    expect("An alias opened from the list shows Works like, offering only agents that are no alias", [Boolean(gpui.byId(form, "works-like-claude")), gpui.byId(form, "works-like-cw")], [true, null]);
  },

  async "space-settings"() {
    const row = { w: { id: "s1", name: "acme", status: "blocked", tabs: [], active: false }, i: 0, g: { name: "herdr", branch: "spike", ahead: 2, behind: 0, repo: "/r", linked: false }, tree: null, kids: 0, folder: null };
    /** @type {Record<string, string>} */
    const shown = {};
    for (const [status, git] of [["mark", "all"], ["bar", "counts"], ["bar", "hide"]]) {
      const bar = await sidebar({ space_status: status, space_git: git });
      shown[`${status}/${git}`] = gpui.text(bar.row(row, t));
    }
    expect("space_status mark and space_git all, counts and hide", shown, { "mark/all": "A | acme | herdr · spike | ↑2 | ●", "bar/counts": "A | acme | ↑2", "bar/hide": "A | acme" });
  },

  async "settings-toast"() {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    files.set(SETTINGS, '{ "version": 2, }');
    const { readSettings } = await import(FOLDERS + "handoff.js");
    await readSettings();
    const { Sidebar } = await import(FOLDERS + "sidebar.js");
    const cx = gpui.context();
    /** @type {Record<number, (cx: any) => void>} */
    const every = {};
    cx.timer.every = (/** @type {number} */ ms, /** @type {(cx: any) => void} */ fn) => { every[ms] ??= fn; return { cancel() {} }; };
    new Sidebar(cx);
    every[3000](cx);
    expect("A broken settings.json raises a toast from the sidebar", notified.map((/** @type {any} */ toast) => toast.title), ["Settings not used"]);
  },

  async "update-on-start"() {
    // With Update install at start, the sidebar's check on load installs a release of the installed major, and its
    //  hourly check never does, even past the wait.
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    files.set(SETTINGS, JSON.stringify({ version: 2, update_install: "start" }));
    const { VERSION } = await import(FOLDERS + "version.js");
    const { STATE } = await import(FOLDERS + "update.js");
    const major = Number(VERSION.split(".")[0]);
    let offered = `${major}.98.0`;
    globalThis.fetch = /** @type {any} */ (async () => ({ ok: true, status: 200, json: async () => ({ tag_name: `v${offered}`, html_url: "u" }) }));
    /** @type {string[]} */
    const installed = [];
    hooks.exec = (_command, args) => args[1]?.includes("just deploy") ? (installed.push(args[3]), { code: 1, stdout: "", stderr: "failed" }) : null;
    sharedState.set(STATE, { checked: Date.now() });
    const { Sidebar } = await import(FOLDERS + "sidebar.js");
    const cx = gpui.context();
    /** @type {Record<number, (cx: any) => void>} */
    const every = {};
    cx.timer.every = (/** @type {number} */ ms, /** @type {(cx: any) => void} */ fn) => { every[ms] ??= fn; return { cancel() {} }; };
    new Sidebar(cx);
    // The sidebar's command loop never ends, so `cx.settle` would wait forever.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const onLoad = [...installed];
    offered = `${major}.99.0`;
    sharedState.set(STATE, { ...sharedState.get(STATE), checked: 0 });
    every[60 * 60 * 1000](cx);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect("Update install at start: the sidebar installs on load, never from its hourly check", [onLoad, installed], [[`${major}.98.0`], [`${major}.98.0`]]);
  },

  async "agents-list-clicks"() {
    const { dialog, cx } = await settingsDialog({ version: 2, mine: { fresh: ["mine"], continue: ["mine", "-c"] } });
    dialog.section = "Agent commands";
    expect("An agent row's tooltip shows its commands, one per line", gpui.byId(dialog.view(t), "agent-mine").props.tooltip, "New chat: mine\nContinue the folder's latest chat: mine -c");
    const rows = () => [...gpui.walk(dialog.view(t))].filter((el) => el.props?.id === "agent-claude").length;
    const folded = rows();
    click(dialog.view(t), "agents-missing", cx);
    const opened = rows();
    dialog.menuFor = "mine";
    gpui.byId(dialog.view(t), "agent-menu").handlers.on_mouse_down_out({}, cx);
    const menu = dialog.menuFor;
    click(dialog.view(t), "agent-mine", cx);
    expect("Not installed unfolds on a click, a click outside closes an agent's menu, a row click opens its form", [folded, opened, menu, dialog.editing], [0, 1, null, { id: "mine", alias: false }]);
    dialog.closeEdit();
    dialog.askDelete("mine", cx);
    const confirm = gpui.byId(dialog.view(t), "agent-delete-confirm");
    expect("The question's delete button is red", [confirm.props.bg, confirm.props.text_color], ["theme.ansi1", "theme.popover"]);
  },

  async "toast-login"() {
    const { default: Toast } = await import("../mods/toast-filter/main.js");
    host.props = { overlay: "o", level: "warning", title: "box", body: "box needs login; run hc machine login box" };
    const toast = new Toast();
    const cx = gpui.context();
    /** @type {string[]} */
    const copied = [];
    cx.write_to_clipboard = (/** @type {string} */ text) => { copied.push(text); };
    const before = gpui.text(toast.draw(cx));
    click(toast.draw(cx), "toast-login-copy", cx);
    expect("A login toast shows the command, and Copy copies it and says so", [before, copied, gpui.text(toast.draw(cx))], [
      "box needs a login: run | hc machine login box | Copy", ["hc machine login box"], "box needs a login: run | hc machine login box | Copied",
    ]);
  },

  async "folder-edit"() {
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    const dialog = new EditDialog({ machine: null, fresh: true, overlay: "e" }, gpui.context());
    expect("A folder's restore choice names Mod settings as what leaving it unset means", gpui.text(dialog.view(t)).includes("Restoring an agent's chat from the archive | As in Mod settings | Resume the chat | Start a new chat"), true);
    expect("With no path variables named, the help does not offer them", gpui.text(dialog.view(t)).includes("Type {"), false);
  },

  async "new-space-start"() {
    sharedState.set("space-folders", { "": { version: 4, list: [{ id: "f1", name: "work", folded: false }], folder_by_space: {}, archive: [], path_vars: { PROJECTS_DIR: "~/Projects" } } });
    host.spaces = [];
    host.panes = [{ pane: "p1", terminal: "t1", tab: "a", cwd: "/srv/other-project", focused: true }];
    const folders = new Set([HOME, `${HOME}/Projects/web`]);
    hooks.exec = (command, args) => {
      if (command === "sh" && args[1].includes("$HOME")) return { code: 0, stdout: HOME, stderr: "" };
      if (command === "test") return { code: folders.has(args[1]) ? 0 : 1, stdout: "", stderr: "" };
      return command === "sh" ? null : { code: 1, stdout: "", stderr: "" };
    };
    const { readSettings } = await import(FOLDERS + "handoff.js");
    const { newSpaceIn } = await import(FOLDERS + "rules.js");
    /** @param {Record<string, unknown>} settings @param {string | null} id */
    const made = async (settings, id = null) => {
      files.set(SETTINGS, JSON.stringify({ version: 2, ...settings }));
      await readSettings();
      await newSpaceIn(null, id);
      return actions.splice(0);
    };
    expect("New space in no folder starts in home, not in the focused terminal's project", await made({}), [["space.new", { machine: "", folder: HOME }]]);
    expect("The New space start folder of Mod settings fills its path variables", await made({ space_start: "{PROJECTS_DIR}/web" }), [["space.new", { machine: "", folder: `${HOME}/Projects/web` }]]);
    expect("A folder with no start folder and no space starts there too", await made({ space_start: "{PROJECTS_DIR}/web" }, "f1"), [["space.new", { machine: "", folder: `${HOME}/Projects/web` }]]);
    const before = notified.length;
    expect("A start folder that is not there makes no space", await made({ space_start: "~/gone" }), []);
    expect("and its toast says to fix it in Mod settings", notified.slice(before).map((toast) => toast.body), [`${HOME}/gone is not a folder. Fix New space start folder in Mod settings.`]);

    const { dialog, cx } = await settingsDialog();
    const field = dialog.numbers.space_start;
    field.type("~/code", cx);
    field.emit("blur", cx);
    await cx.settle();
    const typed = json(SETTINGS).space_start;
    field.type("  ", cx);
    field.emit("blur", cx);
    await cx.settle();
    expect("Mod settings saves a typed start folder and refuses a blank one with a note", [typed, json(SETTINGS).space_start, dialog.settingProblems.space_start], ["~/code", "~/code", "A folder, such as ~ or ~/code."]);
  },

  async "folder-agent"() {
    await stock({ claude: { fresh: ["claude"] }, codex: { fresh: ["codex"] } });
    files.set(CUSTOM, JSON.stringify({ version: 2, "codex-local": { type: "codex", fresh: ["env", "OPENAI_BASE_URL=http://localhost:1234/v1", "codex"] } }));
    sharedState.set("space-folders", { "": { version: 4, folder_by_space: { s1: "f1" }, archive: [], list: [
      { id: "f1", name: "web", folded: false, path: "~/code/web", agent: "claude", agent_start: "open" },
      { id: "f2", name: "api", folded: false, agent: "codex-local", agent_start: "launch" },
      { id: "f3", name: "docs", folded: false, agent: "claude" },
    ] } });
    hooks.exec = (command, args) => {
      if (command === "sh" && args[1].includes("$HOME")) return { code: 0, stdout: HOME, stderr: "" };
      return command === "sh" ? null : { code: 0, stdout: "", stderr: "" };
    };
    host.spaces = [{ id: "s1", name: "web", active: true, tabs: [{ id: "a", active: true }], folder: `${HOME}/code/web`, machine: null }];
    host.panes = [];
    host.terminals = [];
    const { AgentStarts, runningAgent } = await import(FOLDERS + "autostart.js");
    const starts = new AgentStarts();
    const cx = gpui.context();
    const front = { id: "s1", machine: null, folder: "f1" };
    // One second of the sidebar's timer; `wait` keeps the gap after the last agent's terminal showed.
    const step = async (loaded = true, wait = false) => {
      if (!wait) starts.next = 0;
      starts.tick(cx, loaded, front);
      await cx.settle();
      await tick();
      return actions.splice(0);
    };

    const before = await step(false);
    expect("Before this computer's folders file is read, only the folder in front starts its agent, in a tab of its space, keeping focus", before,
      [["tab.new", { space: "s1", argv: ["claude"], focus: false, folder: `${HOME}/code/web` }]]);
    expect("The agent of a folder that starts it by hand is not started", starts.queue.map((/** @type {any} */ q) => q.id), []);
    host.terminals.push({ address: "t7", state: "live", labels: {} });
    const waiting = await step(true, true);
    expect("A new agent waits for the last one's terminal, which gets the folder's label", [waiting, herdr.asked.splice(0)], [[], [["label", "t7", "folders.agent=f1"]]]);
    host.terminals[0].labels["folders.agent"] = "f1";
    expect("When Herdr starts, a folder with no space starts its agent, the user's own one from Agent commands, in a new space", await step(),
      [["space.new", { machine: "", folder: HOME, argv: ["env", "OPENAI_BASE_URL=http://localhost:1234/v1", "codex"] }]]);
    host.terminals.push({ address: "t8", state: "live", labels: {} });
    await step();
    host.terminals[1].labels["folders.agent"] = "f2";
    expect("Each agent is started once since Herdr started, and a running one is not started again", [await step(), await step()], [[], []]);

    starts.ask(null, "f1", { manual: true });
    expect("Start agent on a folder whose agent runs starts nothing", await step(), []);
    starts.stop(null, "f1");
    expect("Stop agent kills its terminal", actions.splice(0), [["terminal.kill", { terminal: "t7" }]]);
    host.terminals[0].state = "exited";
    expect("A stopped agent is not running, and is not started by itself again", [runningAgent(null, "f1"), await step()], [null, []]);
    starts.ask(null, "f1", { manual: true });
    expect("Start agent starts it again, in front", await step(), [["tab.new", { space: "s1", argv: ["claude"], focus: true, folder: `${HOME}/code/web` }]]);

    const { folderMenuView } = await import(FOLDERS + "menus.js");
    const labels = ["f1", "f2", "f3"].map((id) => ["Start agent", "Stop agent"].filter((label) => gpui.text(folderMenuView(t, { id, machine: null, overlay: "m" })).includes(label)));
    sharedState.get("space-folders")[""].list[2].agent = null;
    expect("A folder's menu has Start agent, or Stop agent while it runs, and neither with no agent",
      [...labels, gpui.text(folderMenuView(t, { id: "f3", machine: null, overlay: "m" })).includes("agent")], [["Start agent"], ["Stop agent"], ["Start agent"], false]);

    host.known = [{ key: "claude", name: "Claude Code", installed: true }, { key: "codex", name: "Codex", installed: false }];
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    const dialog = new EditDialog({ edit: "f2", machine: null, fresh: false, overlay: "e" }, cx);
    await cx.settle();
    await tick();
    const choices = dialog.agentChoices;
    click(dialog.view(t), "folder-agent-claude", cx);
    click(dialog.view(t), "folder-agent-start-inherit", cx);
    dialog.saveFolder(cx);
    await cx.settle();
    const picked = sharedState.get("space-folders")[""].list[1];
    const again = new EditDialog({ edit: "f2", machine: null, fresh: false, overlay: "e" }, cx);
    click(again.view(t), "folder-agent-start-launch", cx);
    click(again.view(t), "folder-agent-inherit", cx);
    const hidden = gpui.byId(again.view(t), "folder-agent-start-launch");
    again.saveFolder(cx);
    await cx.settle();
    const dropped = sharedState.get("space-folders")[""].list[1];
    expect("Edit folder offers installed agents and the user's own, saves the one picked, and None drops the agent and when it starts", [
      choices, [picked.agent, picked.agent_start], hidden, "agent" in dropped, "agent_start" in dropped,
    ], [[["claude", "Claude Code"], ["codex-local", "codex-local"]], ["claude", undefined], null, false, false]);
  },

  async "path-variables"() {
    const vars = { PROJECTS_DIR: "~/Projects", CLIENTS: "{PROJECTS_DIR}/clients", LOOP: "{LOOP}/x" };
    sharedState.set("space-folders", { "": { version: 4, list: [{ id: "f1", name: "work", folded: false }], folder_by_space: {}, archive: [], path_vars: vars } });
    const { folders, pathVars, unknownVar } = await import(FOLDERS + "store.js");
    const { folderOf, machineFolder, rule } = await import(FOLDERS + "rules.js");
    const space = { id: "s9", folder: `${HOME}/Projects/clients/b/src`, tabs: [], machine: null };
    expect("A space's folder and a machine's folder come from rules that name a variable",
      [folderOf(space, { list: [{ id: "c", name: "c", match: "{CLIENTS}/b" }], folder_by_space: {}, path_vars: vars }, []),
        machineFolder("vm-1", [], []), machineFolder("other", [{ w: space }], [])],
      ["c", null, null]);
    sharedState.get("space-folders")[""].list[0].match = "{CLIENTS}/b";
    expect("A machine whose space works under a rule's variable joins that folder", machineFolder("other", [{ w: space }], []), "f1");
    delete sharedState.get("space-folders")[""].list[0].match;
    expect("A rule takes a variable that uses another, and {HOME_DIR} is any home",
      [rule("{CLIENTS}/a-*", pathVars({ path_vars: vars }))?.test("/home/me/Projects/clients/a-1/src"), rule("{HOME_DIR}/x", pathVars({}))?.test("/Users/me/x")], [true, true]);
    expect("A key that is no variable name, or whose value is no text, is not offered",
      Object.keys(pathVars({ path_vars: /** @type {any} */ ({ "PROJECTS-DIR": "~/Projects", OK: "/srv", N: 1 }) })), ["OK", "HOME_DIR"]);
    expect("A variable another machine lacks is named with that machine's file", unknownVar("{PROJECTS_DIR}/x", "box"),
      '{PROJECTS_DIR} is not a path variable: name its folder under "path_vars" in ~/.config/herdr-kai/folders.json on box.');
    expect("A value ending in / fills in without a doubled slash", rule("{P}/web", pathVars({ path_vars: { P: "~/Projects/" } }))?.test("/home/me/Projects/web"), true);

    hooks.exec = (command, args) => {
      if (command === "sh" && args[1].includes("$HOME")) return { code: 0, stdout: HOME, stderr: "" };
      if (command === "sh" && args[1].startsWith("ls -d")) return { code: 0, stdout: args[3] === `${HOME}/Projects/w` ? `${HOME}/Projects/web/\n` : "", stderr: "" };
      return command === "sh" ? null : { code: 1, stdout: "", stderr: "" };
    };
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    const cx = gpui.context();
    const dialog = new EditDialog({ edit: "f1", machine: null, fresh: false, overlay: "e" }, cx);
    dialog.path.emit("focus", cx);
    const empty = dialog.hints;
    dialog.path.type("{", cx);
    const opened = dialog.hints;
    dialog.path.type("{PRO", cx);
    const started = dialog.hints;
    dialog.path.type("{PROJECTS_DIR}/w", cx);
    await cx.settle();
    expect("An empty start folder lists nothing, so Tab moves on; a typed { lists the variables, and completion keeps the variable",
      [empty, opened, started, dialog.hints], [[], ["{PROJECTS_DIR}", "{CLIENTS}", "{LOOP}", "{HOME_DIR}"], ["{PROJECTS_DIR}"], ["{PROJECTS_DIR}/web"]]);
    const fresh = new EditDialog({ edit: "f2", machine: null, fresh: true, overlay: "n" }, cx);
    fresh.path.type("{CLIENTS}", cx);
    expect("A new folder started in a variable is named after the variable's folder", fresh.name.value(), "clients");
    expect("The help names the variables on a machine that has some", gpui.text(dialog.view(t)).includes("open a space there. Type { for a path variable."), true);

    dialog.path.type("{NOPE}/x", cx);
    dialog.saveFolder(cx);
    await cx.settle();
    const unknown = dialog.problem;
    dialog.path.type("{LOOP}", cx);
    dialog.saveFolder(cx);
    await cx.settle();
    expect("Save refuses a variable that is not named, or that uses itself, and says which", [unknown, dialog.problem, closed], [
      '{NOPE} is not a path variable: name its folder under "path_vars" in ~/.config/herdr-kai/folders.json.',
      '{LOOP} uses itself in "path_vars" of ~/.config/herdr-kai/folders.json, so it has no folder.',
      [],
    ]);

    dialog.path.type("~/Projects", cx);
    dialog.match.type("{NOPE}/web", cx);
    dialog.saveFolder(cx);
    expect("Rules of their own are refused at once when they name an unknown variable", [dialog.problem, closed],
      ['{NOPE} is not a path variable: name its folder under "path_vars" in ~/.config/herdr-kai/folders.json.', []]);
    dialog.match.type("", cx);

    const template = `${HOME}/tpl/{{name}}`;
    const exec = hooks.exec;
    hooks.exec = (command, args) => command === "test" ? { code: args[1] === template ? 0 : 1, stdout: "", stderr: "" } : exec(command, args);
    dialog.path.type(template, cx);
    dialog.match.type(template, cx);
    dialog.saveFolder(cx);
    await cx.settle();
    expect("A folder whose own name holds {name} saves as it is", [closed, folders(null).list[0].path], [["e"], template]);

    sharedState.get("space-folders")[""].list[0].match = `${template}, web`;
    const kept = new EditDialog({ edit: "f1", machine: null, fresh: false, overlay: "k" }, cx);
    kept.saveFolder(cx);
    await cx.settle();
    expect("Rules already stored are not checked again, so a change of colour alone saves", [kept.problem, closed], [null, ["e", "k"]]);
    hooks.exec = exec;
  },

  async "space-folders"() {
    const bar = await sidebar({});
    Object.assign(bar, { machines: [{ name: "vm", state: "connected" }], folded: new Set(), seen: [] });
    const store = await import(FOLDERS + "store.js");
    sharedState.set("space-folders", {
      [store.key(null)]: { version: 4, list: [{ id: "f1", name: "work" }, { id: "f2", name: "home" }], folder_by_space: { s1: "f2", s2: "f1" }, archive: [] },
      [store.key("vm")]: { version: 4, list: [{ id: "v1", name: "lab" }], folder_by_space: { "r2": "v1" }, archive: [] },
    });
    /** @param {string} id @param {Partial<Record<string, any>>} more */
    const row = (id, more = {}) => ({ w: { id, name: id, status: "idle", tabs: [], active: false }, i: 0, g: null, tree: null, kids: 0, ...more });
    /** @type {{ order: string[], of: Record<string, string> }} */
    const named = { order: [], of: {} };
    // s1 in home with its worktree s4 drawn under it and s5 folded away; s3 in no folder; the machine vm housed in work.
    bar.foldered([row("s1", { kids: 2, under: ["s5"] }), row("s4", { tree: "└─" }), row("s2"), row("s3")], null, t, false, {
      guests: [{ m: "vm", rows: [row("vm/r1", { w: { id: "vm/r1", machine: "vm", name: "r1", tabs: [] } }), row("vm/r2", { w: { id: "vm/r2", machine: "vm", name: "r2", tabs: [] } })], folder: "f1" }],
      named,
    });
    expect("The sidebar shares its folders in the order it draws them, a housed machine's inside the folder taking it in, and the folder each space is drawn in: a worktree, folded or not, its checkout's, another machine's space its own folder, else the folder taking the machine in",
      named, { order: ["work", "lab", "home"], of: { s1: "home", s5: "home", s4: "home", s2: "work", s3: "", "vm/r1": "work", "vm/r2": "lab" } });
  },

  async "nested-folder-names"() {
    const bar = await sidebar({});
    Object.assign(bar, { machines: [], folded: new Set(), seen: [] });
    const store = await import(FOLDERS + "store.js");
    // home sits inside work but comes first in the file's list; s1 is in home, s2 in work.
    sharedState.set("space-folders", {
      [store.key(null)]: { version: 4, list: [{ id: "f2", name: "home", parent: "f1" }, { id: "f1", name: "work" }], folder_by_space: { s1: "f2", s2: "f1" }, archive: [] },
    });
    /** @param {string} id */
    const row = (id) => ({ w: { id, name: id, status: "idle", tabs: [], active: false }, i: 0, g: null, tree: null, kids: 0 });
    /** @type {{ order: string[], of: Record<string, string> }} */
    const named = { order: [], of: {} };
    bar.foldered([row("s1"), row("s2")], null, t, false, { named });
    expect("The sidebar shares a folder inside another right after it, as it draws them, and each space's own folder",
      named, { order: ["work", "home"], of: { s1: "home", s2: "work" } });
  },

  async "folder-groups"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    sharedState.set("space.folders", { order: ["work", "lab", "home"], of: { s1: "home", s2: "work", s3: "", s5: "home", "vm/r2": "lab" } });
    const list = Object.create(Agents.prototype);
    const groups = list.byFolder([{ address: "t1", space: "s1" }, { address: "t2", space: "s3" }, { address: "t3", space: "s2" }, { address: "t4", space: "s5" }, { address: "t5", space: "vm/r2" }, { address: "t6", space: "s9" }]);
    /** @param {any} g */
    const shown = (g) => [g.label, g.members.map((/** @type {any} */ a) => a.address)];
    expect("Grouped by folder follows the folders list's order, gathers a folder's spaces, and ends with No folder, a space not shared yet included",
      groups.map(shown), [["work", ["t3"]], ["lab", ["t5"]], ["home", ["t1", "t4"]], ["No folder", ["t2", "t6"]]]);
  },

  async "folder-groups-drawn"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    const store = await import(FOLDERS + "store.js");
    /** @param {string} id @param {Partial<Record<string, any>>} more */
    const space = (id, more = {}) => ({ id, name: id, status: "idle", tabs: [], active: false, folder: `/w/${id}`, ...more });
    // s1 in work with its worktree w1 folded away, s2 in home, s3 in none; vm housed in work by its name, then box on its own.
    host.spaces = [space("s1"), space("w1"), space("s2"), space("s3"), space("vm/r1", { machine: "vm" })];
    sharedState.set("space-folders", {
      [store.key(null)]: { version: 4, list: [{ id: "f1", name: "work", match: "vm" }, { id: "f2", name: "home" }], folder_by_space: { s1: "f1", s2: "f2" }, archive: [] },
      [store.key("vm")]: { version: 4, list: [{ id: "v1", name: "lab" }], folder_by_space: { r1: "v1" }, archive: [] },
      [store.key("box")]: { version: 4, list: [{ id: "b1", name: "dock" }], folder_by_space: { r1: "b1" }, archive: [] },
    });
    const bar = await sidebar({});
    const repo = '[null,"/r"]';
    Object.assign(bar, {
      machines: [{ name: "vm", state: "connected" }], folded: new Set(), openArchives: new Set(), seen: [], born: {},
      shown: new Set(host.spaces.map((s) => s.id)), foldedRepos: new Set([repo]),
      repos: { git: { '[null,"/w/s1"]': { name: "r", branch: "main", ahead: 0, behind: 0, repo, linked: false }, '[null,"/w/w1"]': { name: "r", branch: "b", ahead: 0, behind: 0, repo, linked: true } } },
    });
    bar.view(t);
    expect("With every other machine housed, the list shares its folders", sharedState.get("space.folders")?.order, ["work", "lab", "home"]);
    host.spaces = [...host.spaces, space("box/r1", { machine: "box" })];
    bar.machines = [...bar.machines, { name: "box", state: "connected" }];
    bar.shown.add("box/r1");
    bar.view(t);
    expect("The Spaces list shares its folders in drawn order, a housed machine's inside the folder taking it in, and each space's folder, a folded worktree's included",
      sharedState.get("space.folders"), { order: ["work", "lab", "home", "dock"], of: { s1: "work", w1: "work", s2: "home", s3: "", "vm/r1": "lab", "box/r1": "dock" } });
    const written = sharedState.get("space.folders");
    bar.view(t);
    expect("An unchanged list is not shared again", sharedState.get("space.folders") === written, true);

    /** @param {string} address @param {string} space */
    const agent = (address, space) => ({ address, space, space_name: space, status: "idle", app: "claude-code", tab: `c-${address}`, seq: 1 });
    host.agents = [agent("t1", "s3"), agent("t2", "box/r1"), agent("t3", "s2"), agent("t4", "vm/r1"), agent("t5", "w1"), agent("t6", "s1"), agent("t7", "s2")];
    host.terminals = host.agents.map((a) => ({ address: a.address, state: "live" }));
    sharedState.set("agents.sort", "folder");
    sharedState.set("agents.pins", ["t7"]);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    const list = Object.create(Agents.prototype);
    Object.assign(list, { listed: new Map(), folded: { "fo-home": true, gone: true }, changed: {}, active: new Set(), background: {}, workflows: {}, hot: null, hovered: null });
    const root = list.draw(gpui.context());
    const heads = [...gpui.walk(root)].map((el) => el.props?.id).filter((id) => /^(fo-|pinned$)/.test(id ?? ""));
    expect("Grouped by folder draws a section per folder in the Spaces list's order, then No folder, a folded section stays folded, and next and prev walk the agents as drawn",
      [heads, host.order, list.folded], [["pinned", "fo-work", "fo-lab", "fo-home", "fo-dock", "fo-"], ["t7", "t5", "t6", "t4", "t3", "t2", "t1"], { "fo-home": true }]);
    expect("A row grouped by folder names its space", gpui.text(root).includes("s1"), true);
  },

  async "pin-follows-agent"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    /** @param {string} address @param {string} [app] */
    const agent = (address, app = "claude-code") => ({ address, space: "s1", space_name: "s1", status: "idle", app, tab: `c-${address}`, seq: 1 });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    sharedState.set("agents.sort", "priority");
    const list = Object.create(Agents.prototype);
    Object.assign(list, { listed: new Map(), folded: {}, changed: {}, active: new Set(), background: {}, workflows: {}, hot: null, hovered: null });
    const cx = gpui.context();
    const pinned = () => sharedState.get("agents.pins");
    /** Draws the list after `ms` more, its terminal t1 running `app` (null: back to its shell). @param {number} ms @param {string | null} app */
    const after = (ms, app) => {
      shift += ms;
      host.agents = [...(app ? [agent("t1", app)] : []), agent("t2")];
      host.terminals = [{ address: "t1", state: "live" }, { address: "t2", state: "live" }];
      list.draw(cx);
    };

    sharedState.set("agents.pins", ["t1", "t2"]);
    after(0, "claude-code");
    after(1000, null);
    expect("A pinned agent that just quit to its shell keeps its pin for a moment", pinned(), ["t1", "t2"]);
    after(1000, "codex");
    after(5000, "codex");
    expect("An agent back in its terminal within the moment keeps the pin, whichever agent it is", pinned(), ["t1", "t2"]);

    after(0, null);
    const timer = cx.timers.find((t) => !t.cancelled);
    shift += 2000;
    const notified = cx.notified;
    cx.fireTimers();
    expect("The list draws again when the moment ends, with no other change to draw it", [timer?.ms, cx.notified - notified], [2000, 1]);
    list.draw(cx);
    expect("A terminal left without an agent for the moment loses its pin, the other agent's pin stays", pinned(), ["t2"]);
    after(1000, "opencode");
    expect("The next agent started in that terminal starts unpinned", pinned(), ["t2"]);

    sharedState.set("agents.pins", ["t1", "t2"]);
    after(0, null);
    after(3000, "claude-code");
    expect("An agent started after the moment, with nothing drawn in between, finds the pin gone", pinned(), ["t2"]);
    shift = 0;
  },

  async "space-sort-custom"() {
    const { drawn } = await sortedSidebar("custom");
    expect("Custom keeps the folders file's order of folders and Herdr's order of spaces, a worktree under its checkout",
      drawn(), ["f2", "s4", "s5", "f4", "s11", "f1", "s2", "s1", "s3", "f3", "s8", "s9", "s10", "s7", "s6"]);
  },

  async "space-sort-name"() {
    const { drawn } = await sortedSidebar("name");
    expect("Name A→Z sorts the folders and the spaces in each and in none, case and accents aside, numbers as numbers, a tie in the order by hand, a worktree staying under its checkout",
      drawn(), ["f4", "s11", "f3", "s8", "s9", "s10", "f2", "s4", "s5", "f1", "s3", "s2", "s1", "s7", "s6"]);
  },

  async "space-sort-name-desc"() {
    const { drawn } = await sortedSidebar("name-desc");
    expect("Name Z→A turns the folders and spaces round, but a tie keeps the order by hand",
      drawn(), ["f1", "s1", "s2", "s3", "f2", "s4", "s5", "f3", "s10", "s8", "s9", "f4", "s11", "s6", "s7"]);
  },

  async "space-sort-recent"() {
    const { drawn } = await sortedSidebar("recent");
    expect("Recent activity puts the space whose agent or tab changed last first, a checkout as its most recent worktree, a folder as its most recent space, and those with none last in the order by hand",
      drawn(), ["f3", "s8", "s9", "s10", "f1", "s3", "s1", "s2", "f4", "s11", "f2", "s4", "s5", "s7", "s6"]);
  },

  async "space-sort-menu"() {
    const { bar } = await sortedSidebar("custom");
    click(bar.view(t), "space-sort");
    expect("The Spaces heading's sort button opens its popup", opened.at(-1), { mod: "folders", kind: "popup", width: 200, height: 136, props: { sortMenu: true } });
    const { sortMenuView } = await import(FOLDERS + "menus.js");
    const menu = sortMenuView(t, { overlay: "s" });
    const rows = [...gpui.walk(menu)].map((el) => el.props?.id ?? "").filter((id) => id.startsWith("sort-"));
    expect("The popup lists Custom, by name either way and Recent activity, with Custom in use", [rows, gpui.byId(menu, "sort-custom").props.bg], [["sort-custom", "sort-name", "sort-name-desc", "sort-recent"], t.selected]);
    click(menu, "sort-name-desc");
    expect("Picking a sort stores it in shared state, which Herdr keeps over a restart, and closes the popup", [sharedState.get("space.sort"), closed], ["name-desc", ["s"]]);
    const button = [...gpui.walk(gpui.byId(bar.view(t), "space-sort"))].find((el) => el.kind === "svg");
    expect("The sort button shows the sort in use", button?.props.icon, "mods/folders/sort-za.svg");
    sharedState.set("space.sort", "recent");
    const recent = [...gpui.walk(gpui.byId(bar.view(t), "space-sort"))].find((el) => el.kind === "svg");
    const snapshots = [...gpui.walk(gpui.byId(bar.view(t), "snapshots-open"))].find((el) => el.kind === "svg");
    expect("Recent activity shows the agents list's history icon, not the clock of the Snapshots button beside it", [recent?.props.icon, snapshots?.props.icon], ["mods/agent-list/history.svg", "mods/workspace-chrome/clock.svg"]);
  },

  async "space-sort-privacy"() {
    const custom = ["f2", "s4", "s5", "f4", "s11", "f1", "s2", "s1", "s3", "f3", "s8", "s9", "s10", "s7", "s6"];
    const name = await sortedSidebar("name");
    sharedState.set("privacy", { on: true });
    const hiddenAz = name.drawn();
    sharedState.set("privacy", { on: true, peek: true });
    const peeked = name.drawn();
    const desc = await sortedSidebar("name-desc");
    sharedState.set("privacy", { on: true });
    expect("While privacy mode hides the names, both sorts by name draw the Custom order, and a peek draws the names' order again",
      [hiddenAz, desc.drawn(), peeked[0]], [custom, custom, "f4"]);
    const button = [...gpui.walk(gpui.byId(desc.bar.view(t), "space-sort"))].find((el) => el.kind === "svg");
    expect("The sort button still shows the sort picked, which comes back when the names show", button?.props.icon, "mods/folders/sort-za.svg");
    const recent = await sortedSidebar("recent");
    sharedState.set("privacy", { on: true });
    expect("Recent activity keeps its order while the names are hidden", recent.drawn()[0], "f3");
  },

  async "space-sort-drag"() {
    const { bar } = await sortedSidebar("name");
    const cx = gpui.context();
    /** @param {string} id @param {string} handler */
    const fire = (id, handler) => gpui.byId(bar.view(t), id).handlers[handler]({}, cx);
    const line = (/** @type {string} */ id) => gpui.byId(bar.view(t), id).kids.some((/** @type {any} */ k) => k.props?.bg === t.accent);
    // s1 (web, in Zeta) dragged over s2 (api-10, in its own folder), then dropped on s4 (dup, in beta 10).
    fire("space-s1", "on_mouse_down:left");
    fire("space-s2", "on_mouse_move");
    expect("A space dragged over one in its own folder shows no line and no lit row, since the sort decides its place", [line("space-s2"), gpui.byId(bar.view(t), "space-s2").props.border_color], [false, undefined]);
    fire("space-s4", "on_mouse_move");
    expect("A space dragged over one in another folder lights that row instead of drawing a line", [line("space-s4"), gpui.byId(bar.view(t), "space-s4").props.border_color], [false, t.accent]);
    fire("space-s4", "on_mouse_up:left");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect("Dropped there it moves into that folder, and Herdr's order of spaces, the order by hand, stays as it was",
      [JSON.parse(files.get(herdr.FOLDERS_FILE) ?? "{}").folder_by_space?.s1, actions.filter(([name]) => name === "space.move")], ["f2", []]);
  },

  async "space-sort-nested"() {
    const custom = await sortedSidebar("custom", true);
    expect("Custom draws the folders inside a folder under its head in the folders file's order, before its spaces",
      custom.drawn(), ["f2", "s4", "s5", "f1", "f4", "s11", "f3", "s8", "s9", "s10", "s2", "s1", "s3", "s7", "s6"]);
    const name = await sortedSidebar("name", true);
    expect("Name A→Z sorts the top folders among themselves and the folders inside one among themselves, under it",
      name.drawn(), ["f2", "s4", "s5", "f1", "f4", "s11", "f3", "s8", "s9", "s10", "s3", "s2", "s1", "s7", "s6"]);
    const desc = await sortedSidebar("name-desc", true);
    expect("Name Z→A turns both levels round",
      desc.drawn(), ["f1", "f3", "s10", "s8", "s9", "f4", "s11", "s1", "s2", "s3", "f2", "s4", "s5", "s6", "s7"]);
    const recent = await sortedSidebar("recent", true);
    expect("Recent activity counts the folders inside a folder in its activity, so Zeta, whose Beta 2 changed last, comes before beta 10",
      recent.drawn(), ["f1", "f3", "s8", "s9", "s10", "f4", "s11", "s3", "s1", "s2", "f2", "s4", "s5", "s7", "s6"]);
  },

  async "space-sort-drag-folder"() {
    const { bar } = await sortedSidebar("name", true);
    const cx = gpui.context();
    /** @param {string} id @param {string} handler */
    const fire = (id, handler) => gpui.byId(bar.view(t), id).handlers[handler]({}, cx);
    const line = (/** @type {string} */ id) => gpui.byId(bar.view(t), id).kids.some((/** @type {any} */ k) => k.props?.bg === t.accent);
    const stored = () => JSON.parse(files.get(herdr.FOLDERS_FILE) ?? "{}").list?.map((/** @type {any} */ x) => `${x.id}:${x.parent ?? "-"}`);
    const before = stored();
    // alpha (inside Zeta) dragged over Beta 2, beside it in Zeta, and dropped there: the sort decides its place.
    fire("folder-f4", "on_mouse_down:left");
    fire("folder-f3", "on_mouse_move");
    expect("Under a sort by name a folder head dragged over one in the same folder shows no line and no lit head", [line("folder-f3"), gpui.byId(bar.view(t), "folder-f3").props.border_color], [false, undefined]);
    fire("folder-f3", "on_mouse_up:left");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect("Dropped there nothing changes, not even the folders file's order", stored(), before);
    // Then dragged over beta 10, at the top, and dropped there: it moves out of Zeta, its place in the list kept.
    fire("folder-f4", "on_mouse_down:left");
    fire("folder-f2", "on_mouse_move");
    expect("Over a head in another folder that head lights up, with no line", [line("folder-f2"), gpui.byId(bar.view(t), "folder-f2").props.border_color], [false, t.accent]);
    fire("folder-f2", "on_mouse_up:left");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect("Dropped there it moves into the folder that head sits in, the folders file's order kept", stored(), ["f2:-", "f4:-", "f1:-", "f3:f1"]);
  },

  async "space-sort-drag-custom"() {
    const { bar } = await sortedSidebar("custom");
    const cx = gpui.context();
    /** @param {string} id @param {string} handler */
    const fire = (id, handler) => gpui.byId(bar.view(t), id).handlers[handler]({}, cx);
    fire("folder-f1", "on_mouse_down:left");
    expect("Under Custom a folder head starts a reorder", bar.moving?.id, "f1");
    bar.endDrag();
    fire("space-s1", "on_mouse_down:left");
    fire("space-s4", "on_mouse_move");
    const row = gpui.byId(bar.view(t), "space-s4");
    expect("Under Custom a space dragged over another shows the line where it goes", row.kids.some((/** @type {any} */ k) => k.props?.bg === t.accent), true);
    fire("space-s4", "on_mouse_up:left");
    expect("Dropped there it takes that place in Herdr's order", actions.filter(([name]) => name === "space.move"), [["space.move", { id: "s1", index: 4 }]]);
  },

  async "space-sort-step"() {
    const { bar, drawn } = await sortedSidebar("name");
    host.spaces[1].active = true;
    drawn();
    bar.step(1);
    bar.step(-1);
    expect("Next and previous space walk the spaces as the sort draws them: from web down to émile, up to api-10",
      actions.filter(([name]) => name === "space.select").map(([, args]) => args.id), ["s7", "s2"]);
  },

  async "hover-lets-go"() {
    const bounds = { x: 0, y: 0, width: 200, height: 30 };
    const near = { local_position: { x: 20, y: 10 }, bounds };
    const outside = [{ x: 20, y: 300 }, { x: 250, y: 10 }, { x: 20, y: -5 }, { x: -5, y: 10 }].map((local_position) => ({ local_position, bounds }));
    /** Holds on a move inside, lets go on one outside, from each side. @param {(move: object) => unknown} move @param {() => unknown} read @param {() => void} reset */
    const sides = (move, read, reset) => outside.map((away) => {
      reset();
      move(near);
      const held = read();
      move(away);
      return [held, read()];
    });

    const { default: Agents } = await import("../mods/agent-list/main.js");
    host.agents = [{ address: "t1", space: "s1", space_name: "s1", status: "working", app: "claude-code", tab: "c1", seq: 1 }];
    host.terminals = [{ address: "t1", state: "live" }];
    sharedState.set("agents.sort", "priority");
    sharedState.set("agents.pins", []);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    const list = Object.create(Agents.prototype);
    Object.assign(list, { listed: new Map(), folded: {}, changed: {}, active: new Set(), background: {}, workflows: {}, hot: null, hovered: null });
    const cx = gpui.context();
    const rowSides = sides((e) => gpui.byId(list.draw(cx), "ag-t1").handlers.on_window_mouse_move(e, cx), () => list.hovered, () => { list.hovered = "t1"; });
    expect("A hovered agent row lets go when the pointer moves outside it on any side", rowSides, outside.map(() => ["t1", null]));
    list.hovered = "t1";
    const staleRow = gpui.byId(list.draw(cx), "ag-t1").handlers.on_window_mouse_move;
    list.hovered = "t2";
    staleRow(outside[0], cx);
    expect("A row's listener from an older frame leaves the hover another row took since", list.hovered, "t2");
    list.hovered = "t1";
    const pinSides = sides((e) => gpui.byId(list.draw(cx), "pin-t1").handlers.on_window_mouse_move(e, cx), () => list.hot, () => { list.hot = "pin-t1"; });
    expect("A lit pin lets go when the pointer moves outside it, even back onto its own row", pinSides, outside.map(() => ["pin-t1", null]));
    host.terminals = [{ address: "t1", state: "live" }, { address: "k1", parent: "t1", state: "live", status: "working" }];
    const foldSides = sides((e) => gpui.byId(list.draw(cx), "fold-t1").handlers.on_window_mouse_move(e, cx), () => list.hot, () => { list.hot = "fold-t1"; });
    expect("A lit fold arrow lets go when the pointer moves outside it", foldSides, outside.map(() => ["fold-t1", null]));
    host.terminals = [{ address: "t1", state: "live" }];

    const bar = await sidebar({});
    const row = { w: { id: "s1", name: "acme-api", status: "idle", tabs: [], active: false }, i: 0, g: null, tree: null, kids: 0, folder: "f1" };
    const spaceSides = sides((e) => bar.row(row, t).handlers.on_window_mouse_move(e, cx), () => bar.hovered, () => { bar.hovered = "s1"; });
    expect("A hovered space row lets go when the pointer moves outside it on any side", spaceSides, outside.map(() => ["s1", null]));
    const archived = { id: "a1", label: "old-api", archived_at: 0 };
    const archivedSides = sides((e) => bar.archivedRow(null, archived, 8, t).handlers.on_window_mouse_move(e, cx), () => bar.hovered, () => { bar.hovered = "a1"; });
    expect("A hovered archived row lets go when the pointer moves outside it on any side", archivedSides, outside.map(() => ["a1", null]));
  },

  async "agent-order"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    host.agents = [{ address: "t1", space: "s1", space_name: "s1", status: "idle", app: "claude-code", tab: "c1", seq: 1 }];
    host.terminals = [{ address: "t1", state: "live" }];
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    const list = Object.create(Agents.prototype);
    Object.assign(list, { listed: new Map(), folded: {}, changed: {}, active: new Set(), background: {}, workflows: {}, hot: null, hovered: null });
    host.layout = { id: "root", children: [{ id: "sidebar-lists", active: "inbox" }] };
    host.order = [];
    list.draw(gpui.context());
    const underInbox = host.order;
    host.layout.children[0].active = "lists";
    list.draw(gpui.context());
    expect("The agents list sets the order next and prev walk only while it shows, since the inbox sets its own", [underInbox, host.order], [[], ["t1"]]);
  },

  async "folder-hint-follow"() {
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    const cx = gpui.context();
    const dialog = new EditDialog({ machine: null, fresh: true, overlay: "e" }, cx);
    dialog.path.type("/srv/Proj", cx);
    expect("Typing the start folder fills the rules and the name", [dialog.match.value(), dialog.name.value()], ["/srv/Proj", "Proj"]);
    Object.assign(dialog, { hints: ["/srv/Projects/web"], hintFor: "path", hintAt: 0 });
    click(dialog.view(t), "folder-hint-path-0", cx);
    expect("A start folder taken from a hint carries on to the rules and the name, as typing does", [dialog.path.value(), dialog.match.value(), dialog.name.value()], ["/srv/Projects/web", "/srv/Projects/web", "web"]);
  },

  async "folder-hint-own-rules"() {
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    const cx = gpui.context();
    const dialog = new EditDialog({ machine: null, fresh: true, overlay: "e" }, cx);
    dialog.path.type("/srv/code/", cx);
    dialog.match.type("/srv/code/", cx);
    Object.assign(dialog, { hints: ["/srv/code/web"], hintFor: "match", hintAt: 0 });
    click(dialog.view(t), "folder-hint-match-0", cx);
    const rules = dialog.match.value();
    Object.assign(dialog, { hints: ["/srv/code/api"], hintFor: "path", hintAt: 0 });
    click(dialog.view(t), "folder-hint-path-0", cx);
    expect("Rules taken from a hint stay when the start folder is taken from one", [rules, dialog.path.value(), dialog.match.value()], ["/srv/code/web", "/srv/code/api", "/srv/code/web"]);
    Object.assign(dialog, { hints: ["/srv/code/api"], hintFor: "match", hintAt: 0 });
    click(dialog.view(t), "folder-hint-match-0", cx);
    dialog.path.type("/srv/code/ui", cx);
    expect("Rules taken from a hint that is the start folder follow it again", dialog.match.value(), "/srv/code/ui");
  },

  async "folder-choose-follow"() {
    sharedState.set("space-folders", { "": { version: 4, list: [], folder_by_space: {}, archive: [], path_vars: { PROJECTS_DIR: "/srv/Projects" } } });
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    const cx = gpui.context();
    const dialog = new EditDialog({ machine: null, fresh: true, overlay: "e" }, cx);
    host.picked = "/srv/Projects/web";
    click(dialog.view(t), "folder-choose", cx);
    await cx.settle();
    expect("A chosen start folder, written from its path variable, fills the rules and the name",
      [dialog.path.value(), dialog.match.value(), dialog.name.value()], ["{PROJECTS_DIR}/web", "{PROJECTS_DIR}/web", "web"]);
  },

  async "nested-folders"() {
    const store = await import(FOLDERS + "store.js");
    const { folderMenuView, deleteFolder } = await import(FOLDERS + "menus.js");
    const { DeleteDialog, EditDialog } = await import(FOLDERS + "dialogs.js");
    const chain = [{ id: "a", name: "client", folded: false }, { id: "b", name: "backend", folded: false, parent: "a" }, { id: "c", name: "api", folded: false, parent: "b" }, { id: "d", name: "infra", folded: false }];
    const shape = store.nesting([...chain, { id: "x", name: "lost", folded: false, parent: "gone" }, { id: "l1", name: "one", folded: false, parent: "l2" }, { id: "l2", name: "two", folded: false, parent: "l1" }]);
    expect("A chain nests, a missing parent and a loop sit at the top", ["a", "b", "c", "x", "l1", "l2"].map((id) => [shape.depth(id), shape.up.get(id)]), [[0, null], [1, "a"], [2, "b"], [0, null], [0, null], [0, null]]);
    const homes = store.nesting(chain);
    expect("A folder goes only where it and the folders in it fit three deep, never into itself", [homes.homesFor("a").map((x) => x.id), homes.homesFor("d").map((x) => x.id), homes.homesFor("c").map((x) => x.id)], [[], ["a", "b"], ["a", "b", "d"]]);

    const data = { version: 4, list: chain, folder_by_space: { s1: "c", s2: "a" }, archive: [] };
    // The folders as `list`, once every save still running has written the file.
    const reset = async (/** @type {any[]} */ list) => {
      await tick();
      sharedState.set("space-folders", { [store.key(null)]: { ...data, list } });
      files.set(herdr.FOLDERS_FILE, JSON.stringify({ ...data, list }));
    };
    await reset(chain);
    const items = (/** @type {string} */ id) => gpui.text(folderMenuView(t, { id, machine: null, overlay: "m" }));
    expect("New folder here shows while a folder can take one more level", ["a", "b", "c"].map((id) => items(id).includes("New folder here")), [true, true, false]);
    click(folderMenuView(t, { id: "b", machine: null, overlay: "m" }), "folder-folder");
    const asked = /** @type {any} */ (opened.at(-1)?.props);
    expect("New folder here opens a new folder's dialog inside that folder", [asked.fresh, asked.parent, asked.machine], [true, "b", null]);
    const before = sharedState.get("space-folders");
    sharedState.set("space-folders", { ...before, [store.key("vm1")]: { ...data, list: chain } });
    click(folderMenuView(t, { id: "b", machine: "vm1", overlay: "m" }), "folder-folder");
    expect("New folder here on another machine's folder makes it on that machine", [opened.at(-1)?.props.machine, opened.at(-1)?.props.parent], ["vm1", "b"]);
    sharedState.set("space-folders", before);

    const { default: Spaces } = await import(FOLDERS + "main.js");
    host.props = { ...asked, overlay: "e" };
    const view = new Spaces();
    view.init(null, gpui.context());
    const fresh = /** @type {any} */ (view.screen);
    expect("Inside folder offers the folders with room by their path, the new one's chosen", [gpui.text(fresh.view(t)).includes("Inside folder | None | client | client / backend | infra"), fresh.chosenParent], [true, "b"]);
    fresh.saveFolder(gpui.context());
    expect("Saved, the new folder sits in that folder", store.folders(null).list.find((/** @type {any} */ x) => x.id === asked.edit)?.parent, "b");
    await reset(chain);

    const renamed = new EditDialog({ edit: "b", machine: null, fresh: false, overlay: "e3" }, gpui.context());
    renamed.name.set_value("back");
    renamed.saveFolder(gpui.context());
    expect("Renaming a nested folder keeps it where it is", store.folders(null).list.find((/** @type {any} */ x) => x.id === "b"), { id: "b", name: "back", folded: false, parent: "a", path: null, match: null, env: null, color: null, restore: null });
    await reset(chain);

    const stale = new EditDialog({ edit: "c", machine: null, fresh: false, overlay: "e4" }, gpui.context());
    stale.chosenParent = "gone";
    stale.saveFolder(gpui.context());
    expect("A folder chosen in the dialog and deleted before Save leaves the folder where it was", store.folders(null).list.find((/** @type {any} */ x) => x.id === "c")?.parent, "b");
    await reset(chain);

    const moved = new EditDialog({ edit: "c", machine: null, fresh: false, overlay: "e2" }, gpui.context());
    moved.chosenParent = null;
    moved.saveFolder(gpui.context());
    expect("Inside folder set to None moves a folder to the top and drops its parent", "parent" in store.folders(null).list.find((/** @type {any} */ x) => x.id === "c"), false);
    await reset(chain);

    const bar = await sidebar({});
    Object.assign(bar, { openArchives: new Set() });
    bar.reorder(null, "d", "c");
    expect("A head dropped on a head inside another folder moves into that folder", store.folders(null).list.map((/** @type {any} */ x) => [x.id, x.parent ?? null]), [["a", null], ["b", "a"], ["d", "b"], ["c", "b"]]);
    await reset(chain);
    const line = (/** @type {string} */ from, /** @type {string} */ to) => {
      Object.assign(bar, { moving: { machine: null, id: from, index: 9 }, overMove: to });
      const head = bar.folderHead(chain.find((x) => x.id === to), 0, null, [], t, false, 0);
      bar.endDrag();
      return head.kids.some((/** @type {any} */ el) => el.props?.bg === "theme.accent");
    };
    expect("The drop line shows only where the folder may go", [line("d", "c"), line("a", "c"), line("c", "d")], [true, false, true]);
    bar.reorder(null, "a", "c");
    expect("A head dropped on a folder inside it stays where it was", store.folders(null).list, chain);
    bar.reorder(null, "c", "a");
    expect("A nested head dropped on a top-level head moves out to the top", store.folders(null).list.map((/** @type {any} */ x) => [x.id, x.parent ?? null]), [["c", null], ["a", null], ["b", "a"], ["d", null]]);
    await reset(chain);

    const space = (/** @type {string} */ id, /** @type {string} */ status) => ({ w: { id, name: id, status, tabs: [], active: false, machine: null }, i: 0, g: null, tree: null, kids: 0 });
    await reset(chain.map((x) => x.id === "a" ? { ...x, folded: true } : x));
    /** @type {any[]} */
    const seen = [];
    const drawn = bar.foldered([space("s1", "blocked"), space("s2", "idle")], null, t, false, { seen });
    const ids = drawn.map((/** @type {any} */ el) => el.props.id);
    expect("A folded folder hides the folders in it and their spaces", [ids, seen.map((e) => [e.id, e.shown])], [["folder-a", "folder-d"], [["s1", false], ["s2", false]]]);
    const head = gpui.byId(drawn[0], "folder-a");
    expect("A folded head counts and shows the state of every folder inside it", [gpui.text(head).includes("2"), [...gpui.walk(head)].some((el) => el.props?.text_color === "theme.blocked")], [true, true]);

    await reset(chain);
    const open = bar.foldered([space("s1", "idle"), space("s2", "idle")], null, t, false, { seen: [] });
    expect("Each level sits 18px further in", open.map((/** @type {any} */ el) => [el.props.id, el.props.pl]), [["folder-a", 8], ["folder-b", 26], ["folder-c", 44], ["space-s1", 62], ["space-s2", 26], ["folder-d", 8]]);
    const deep = ["e1", "e2", "e3", "e4", "e5"].map((id, n) => ({ id, name: id, folded: false, ...(n ? { parent: `e${n}` } : {}) }));
    await reset(deep);
    expect("A chain written deeper by hand stops moving in at three levels", bar.foldered([], null, t, false, { seen: [] }).map((/** @type {any} */ el) => el.props.pl), [8, 26, 44, 62, 62]);

    await reset(chain);
    data.archive = [{ id: "r1", name: null, label: "old", folder: "c", archived_at: 1, restore: null, color: null, pin: null, tabs: [] }];
    await reset(chain);
    const archived = bar.foldered([], null, t, false, { seen: [] }).find((/** @type {any} */ el) => el.props.id === "archive-/c");
    expect("A nested folder's archive sits with its spaces", archived?.props.pl, 62);
    await reset(chain.map((x) => x.id === "a" ? { ...x, folded: true } : x));
    expect("A folded folder hides the archive of a folder inside it", bar.foldered([], null, t, false, { seen: [] }).map((/** @type {any} */ el) => el.props.id), ["folder-a", "folder-d"]);
    data.archive = [];

    Object.assign(bar, { machines: [{ name: "vm1", state: "connected" }], folded: new Set() });
    const guest = { m: "vm1", rows: [{ ...space("vm1:s9", "working"), w: { ...space("vm1:s9", "working").w, machine: "vm1" } }], folder: "b" };
    await reset(chain);
    const withMachine = bar.foldered([space("s1", "idle"), space("s2", "idle")], null, t, false, { guests: [guest], seen: [] });
    const machineHead = withMachine.find((/** @type {any} */ el) => el.props.id === "machine-vm1");
    const machineSpace = withMachine.find((/** @type {any} */ el) => el.props.id === "space-vm1:s9");
    expect("A machine in a nested folder sits with that folder's spaces", [machineHead?.props.pl, machineSpace?.props.pl], [44, 44]);
    sharedState.set("space-folders", { ...sharedState.get("space-folders"), [store.key("vm1")]: { version: 4, list: [{ id: "r1", name: "own", folded: false }], folder_by_space: { "vm1:s9": "r1" }, archive: [] } });
    const ownFolder = bar.foldered([], null, t, false, { guests: [guest], seen: [] }).find((/** @type {any} */ el) => el.props.id === "folder-r1");
    expect("A machine's own folders sit level with the nested folder that machine is in", ownFolder?.props.pl, 26);
    await reset(chain);
    await reset(chain.map((x) => x.id === "a" ? { ...x, folded: true } : x));
    /** @type {any[]} */
    const steps = [];
    const shut = bar.foldered([space("s1", "idle"), space("s2", "idle")], null, t, false, { guests: [guest], seen: steps });
    expect("A folded head counts a machine in a folder inside it, and the keys skip its spaces", [gpui.text(shut[0]).includes("3"), [...gpui.walk(shut[0])].some((el) => el.props?.icon?.endsWith("spinner.svg")), steps.find((e) => e.id === "vm1:s9")?.shown], [true, true, false]);

    const asks = (/** @type {string} */ folder) => gpui.text(new DeleteDialog({ folder, archived: null, machine: null, overlay: "q" }).view(t)).includes("The folders in it move up a level.");
    expect("The delete question says the folders in it move up, only when it has some", [asks("b"), asks("d")], [true, false]);
    deleteFolder(null, "b");
    expect("Deleting a folder moves the folders in it up into its own", store.folders(null).list.map((/** @type {any} */ x) => [x.id, x.parent ?? null]), [["a", null], ["c", "a"], ["d", null]]);
  },

  async "pin-drag"() {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    const { default: Agents } = await import("../mods/agent-list/main.js");
    host.agents = ["t1", "t2", "t3", "t4"].map((address) => ({ address, space: "s1", space_name: address, status: "working", app: "claude-code" }));
    const list = Object.create(Agents.prototype);
    Object.assign(list, { listed: new Map(), hot: null, hovered: null, dragPin: null, overPin: null, background: {}, workflows: {}, folded: {}, changed: {}, active: new Set() });
    const cx = gpui.context();
    /**
     * @param {string} from
     * @param {string} to
     */
    const drag = (from, to) => {
      gpui.byId(list.draw(cx), `ag-${from}`).handlers["on_mouse_down:left"]({}, cx);
      const target = gpui.byId(list.draw(cx), `ag-${to}`);
      target.handlers.on_mouse_move({ pressed_button: "left" }, cx);
      gpui.byId(list.draw(cx), "ag-list").handlers.on_window_mouse_move({ pressed_button: "left" }, cx);
      const view = list.draw(cx);
      const lines = [...gpui.walk(view)].filter((el) => el.props?.bg === "theme.accent").map((el) => ("top" in el.props ? "top" : "bottom"));
      const dimmed = gpui.byId(view, `ag-${from}`).props.opacity ?? 1;
      gpui.byId(list.draw(cx), `ag-${to}`).handlers["on_mouse_up:left"]({}, cx);
      return { lines, dimmed };
    };
    sharedState.set("agents.pins", ["t1", "t2", "t3"]);
    const down = drag("t1", "t3");
    const afterDown = sharedState.get("agents.pins");
    const up = drag("t1", "t3");
    expect("A pinned row dragged onto another lands after it going down and before it going up, dimmed, with a line on the side it goes", [down, afterDown, up, sharedState.get("agents.pins")], [
      { lines: ["bottom"], dimmed: 0.5 }, ["t2", "t3", "t1"], { lines: ["top"], dimmed: 0.5 }, ["t2", "t1", "t3"],
    ]);

    gpui.byId(list.draw(cx), "ag-t1").handlers["on_mouse_down:left"]({}, cx);
    gpui.byId(list.draw(cx), "ag-list").handlers["on_mouse_up:left"]({}, cx);
    expect("A release over the list but on no row ends the drag and moves nothing", [list.dragPin, sharedState.get("agents.pins")], [null, ["t2", "t1", "t3"]]);

    gpui.byId(list.draw(cx), "ag-t2").handlers["on_mouse_down:left"]({}, cx);
    const pressed = list.draw(cx);
    const pressedLook = [[...gpui.walk(pressed)].filter((el) => el.props?.bg === "theme.accent").length, gpui.byId(pressed, "ag-t2").props.opacity ?? 1];
    gpui.byId(list.draw(cx), "ag-t2").handlers["on_mouse_up:left"]({}, cx);
    expect("A click on a pinned row draws no line, dims nothing and keeps the order", [pressedLook, sharedState.get("agents.pins")], [[0, 1], ["t2", "t1", "t3"]]);

    gpui.byId(list.draw(cx), "ag-t2").handlers["on_mouse_down:left"]({}, cx);
    sharedState.set("agents.pins", ["t1", "t3"]);
    gpui.byId(list.draw(cx), "ag-t3").handlers["on_mouse_up:left"]({}, cx);
    expect("An agent unpinned while it is dragged is not pinned again by the drop", sharedState.get("agents.pins"), ["t1", "t3"]);
    sharedState.set("agents.pins", ["t2", "t1", "t3"]);

    gpui.byId(list.draw(cx), "ag-t4").handlers["on_mouse_down:left"]?.({}, cx);
    expect("An unpinned row starts no drag", list.dragPin, null);

    gpui.byId(list.draw(cx), "ag-t1").handlers["on_mouse_down:left"]({}, cx);
    gpui.byId(list.draw(cx), "ag-t3").handlers.on_mouse_move({ pressed_button: "left" }, cx);
    gpui.byId(list.draw(cx), "ag-t3").handlers.on_hover(false, cx);
    const left = [...gpui.walk(list.draw(cx))].filter((el) => el.props?.bg === "theme.accent").length;
    list.endPinDrag();
    expect("Leaving a pinned row for a header takes its line away", left, 0);

    gpui.byId(list.draw(cx), "ag-t1").handlers["on_mouse_down:left"]({}, cx);
    gpui.byId(list.draw(cx), "ag-list").handlers.on_window_mouse_move({}, cx);
    expect("A drag released outside the list ends on the next move without the button", [list.dragPin, list.overPin], [null, null]);

    // A press goes from the element under the pointer out to the list, until a handler stops it.
    /**
     * @param {any} root
     * @param {string} id
     * @returns {any[]}
     */
    const pathTo = (root, id) => {
      if (root?.props?.id === id) return [root];
      for (const kid of root?.kids ?? []) {
        const found = pathTo(kid, id);
        if (found.length) return [...found, root];
      }
      return [];
    };
    /** @param {string} id */
    const pressOn = (id) => {
      let stopped = false;
      const press = { ...cx, stop_propagation: () => { stopped = true; } };
      for (const el of pathTo(list.draw(cx), id)) {
        el.handlers["on_mouse_down:left"]?.({}, press);
        if (stopped) break;
      }
    };
    list.hovered = "t1";
    pressOn("pin-t1");
    expect("A press on a pinned row's Unpin button starts no drag", list.dragPin, null);
    list.hovered = null;
    host.terminals = [...host.agents, { address: "k1", parent: "t1", status: "working" }].map((k) => ({ ...k, state: "live" }));
    for (const id of ["fold-t1", "agent-fold-t1"]) {
      pressOn(id);
      expect(`A press on ${id} starts no drag`, [pathTo(list.draw(cx), id).length > 0, list.dragPin], [true, null]);
      list.endPinDrag();
    }
    host.terminals = [];

    expect("A drop on an unpinned row changes no pin", [drag("t2", "t4"), sharedState.get("agents.pins"), list.dragPin], [{ lines: [], dimmed: 0.5 }, ["t2", "t1", "t3"], null]);
  },

  async "busy-claude-only"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    host.agents = [{ address: "t1", space: "s1", status: "idle", app: "opencode" }];
    hooks.hc = () => ({ code: 0, stdout: "> 1 thought\n", stderr: "" });
    const list = Object.create(Agents.prototype);
    Object.assign(list, { background: {}, workflows: {} });
    const cx = gpui.context();
    list.readBackground(cx);
    await cx.settle();
    expect("An OpenCode screen is never read as background work", [sharedState.get("agents.busy") ?? [], list.background], [[], {}]);
  },

  async "finish-opencode"() {
    const alerts = await finishAlerts({ finish_wait: 3 });
    host.agents = [{ address: "t1", status: "done", app: "opencode" }];
    hooks.hc = () => ({ code: 0, stdout: "I committed the fix.\n 3 files changed, 12 insertions(+), 2 deletions(-)\n", stderr: "" });
    alerts.finish("t1");
    await alerts.advance(1_000_000 + 4000);
    await tick();
    expect("An OpenCode finish rings: only Claude Code's footer holds one", [notified.map((toast) => toast.title), alerts.verdicts()], [["t1 finished"], [["o1", "rung", null]]]);
  },

  async "finish-claude-footer"() {
    const alerts = await finishAlerts({ finish_wait: 3 });
    const rule = "─".repeat(20);
    /** @type {Record<string, string>} */
    const screens = {
      t1: `> done\n${rule}\n⏵⏵ auto mode on · 1 shell · ↓ to manage\n`,
      t2: `> done\n${rule}\n⏵⏵ auto mode on\n◯ general-purpose  Trimming axis headings in s1.md\n`,
      t3: `> done\n${rule}\n⏵⏵ auto mode on\n◯ review-round  ░░▓▓  2/5 · 8m29s\n`,
      t4: `> done\n${rule}\n⏵⏵ auto mode on\n`,
    };
    host.agents = Object.keys(screens).map((address) => ({ address, status: "done", app: "claude-code" }));
    hooks.hc = (args) => ({ code: 0, stdout: screens[args[1]], stderr: "" });
    for (const terminal of Object.keys(screens)) alerts.finish(terminal);
    await alerts.advance(1_000_000 + 4000);
    await tick();
    expect("A Claude Code finish waits while its footer counts a shell, a sub-agent or a workflow", [notified.map((toast) => toast.title), alerts.verdicts()], [
      ["t4 finished"], [["o1", "dropped", "background"], ["o2", "dropped", "background"], ["o3", "dropped", "workflow"], ["o4", "rung", null]],
    ]);
  },

  async "settings-redraw"() {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    files.set(SETTINGS, JSON.stringify({ version: 2 }));
    const { readSettings } = await import(FOLDERS + "handoff.js");
    await readSettings();
    const { Sidebar } = await import(FOLDERS + "sidebar.js");
    const cx = gpui.context();
    /** @type {Record<number, (cx: any) => void>} */
    const every = {};
    cx.timer.every = (/** @type {number} */ ms, /** @type {(cx: any) => void} */ fn) => { every[ms] ??= fn; return { cancel() {} }; };
    const pause = () => new Promise((done) => setTimeout(done, 100));
    new Sidebar(cx);
    await pause();
    every[3000](cx);
    await pause();
    const first = cx.notified;
    every[3000](cx);
    const same = cx.notified;
    files.set(SETTINGS, JSON.stringify({ version: 2, space_git: "hide" }));
    await readSettings();
    await pause();
    const before = cx.notified;
    every[3000](cx);
    expect("The sidebar redraws once a setting changed, and not when none did", [same - first, cx.notified - before], [0, 1]);
  },

  async "default-account"() {
    if (process.platform !== "linux") return;

    const { found, argv } = await agentUnder(() => "sleep 30", ".claude");
    expect("A chat of an agent with no CLAUDE_CONFIG_DIR is found in ~/.claude, whatever Herdr's own value", found, { agent: "claude", session: "chat-1", cwd: "/w", guessed: false, shell: process.pid, env: { CLAUDE_CONFIG_DIR: null } });
    expect("It is resumed with CLAUDE_CONFIG_DIR unset", argv, ["env", "-u", "CLAUDE_CONFIG_DIR", "claude", "--resume", "chat-1"]);
  },

  async "wrapper-script"() {
    // `~/bin/claudec`: `#!/bin/sh` then `CLAUDE_CONFIG_DIR=~/.claude-c claude "$@"`, a script in place of a function.
    const { found, home } = await agentUnder((home) => `printf '#!/bin/sh\\nCLAUDE_CONFIG_DIR=%s/acct sleep 30\\ntrue\\n' '${home}' > '${home}/claudec'; chmod +x '${home}/claudec'; exec '${home}/claudec'`, "acct");
    expect("A chat under a wrapper script setting CLAUDE_CONFIG_DIR is found in that directory", found, { agent: "claude", session: "chat-1", cwd: "/w", guessed: false, shell: process.pid, env: { CLAUDE_CONFIG_DIR: `${home}/acct` } });
  },

  async "agent-null-twice"() {
    await stock({ claude: { fresh: ["claude"] } });
    files.set(CUSTOM, JSON.stringify({ version: 2, claude: null }));
    const { agentTable, rereadAgents } = await import(FOLDERS + "agents.js");
    const removed = Object.hasOwn(await agentTable(), "claude");
    files.set(CUSTOM, JSON.stringify({ version: 2 }));
    rereadAgents();
    expect("A stock agent the user's file removes comes back once the file stops removing it", [removed, Object.hasOwn(await agentTable(), "claude")], [false, true]);
  },

  async "agent-table"() {
    await stock({
      claude: { match: ["claude-code"], fresh: ["claude"], resume: ["claude", "--resume", "{session}"], find: { run: "cat x", session: "sessionId", folder: "cwd" } },
    });
    files.set(CUSTOM, JSON.stringify({ version: 2, claudew: { type: "claude" }, claude: { find: { folder: "dir" } }, bad: { fresh: [] } }));
    const { agentTable } = await import(FOLDERS + "agents.js");
    const { agentIn } = await import(FOLDERS + "sessions.js");
    const agents = await agentTable();
    const info = { status: { app: "claude-code" }, foreground: { name: "claudew", argv: ["claudew"] } };
    expect("An alias is told apart by its program, keeps no match, and a find is merged key by key", [agentIn(agents, info), agents.claudew?.match, agents.claude?.find], [
      "claudew", undefined, { run: "cat x", session: "sessionId", folder: "dir" },
    ]);
    expect("A broken agent of the user's file is skipped with a toast naming it", [Object.hasOwn(agents, "bad"), notified.map((toast) => toast.title)], [false, ["Agents skipped"]]);
  },

  async "find-no-env"() {
    await stock({ claude: { match: ["claude-code"], fresh: ["claude"], find: { run: "cat x", session: "sessionId" } } });
    const { agentSession } = await import(FOLDERS + "sessions.js");
    hooks.exec = (command, args) => (command === "sh" ? { code: 0, stdout: "6\n-\n", stderr: "" } : { code: 0, stdout: JSON.stringify({ sessionId: "chat-1" }), stderr: "" });
    hooks.hc = () => ({ code: 0, stdout: JSON.stringify({ pid: 5, foreground: { pid: 6, name: "claude", argv: ["claude"], cwd: "/w" }, cwd: "/w", title: "x", status: { app: "claude-code" } }), stderr: "" });
    const found = await agentSession(null, "t1");
    expect("An agent with a find and no env names stores no env", [found?.session, found && "env" in found], ["chat-1", false]);
  },

  async "folders-move"() {
    // The real move script on a scratch home: the old folders take the new name, a second start changes nothing,
    //  and a folder already under the new name is never written over.
    const scratch = fileURLToPath(new URL("../node_modules/.cache/check-mods/", import.meta.url));
    mkdirSync(scratch, { recursive: true });
    const home = mkdtempSync(scratch);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("XDG_")));
    hooks.exec = (command, args) => {
      const reply = spawnSync(command, [...args.slice(0, 3), home], { encoding: "utf8", env });
      return { code: reply.status ?? 1, stdout: reply.stdout, stderr: reply.stderr };
    };
    const start = async (/** @type {number} */ count) => (await import(`${FOLDERS}handoff.js?move=${count}`)).moved;
    const read = (/** @type {string} */ path) => (existsSync(`${home}/${path}`) ? readFileSync(`${home}/${path}`, "utf8") : null);

    for (const dir of [".config", ".local/state", ".cache"]) mkdirSync(`${home}/${dir}/herdr-mods`, { recursive: true });
    writeFileSync(`${home}/.config/herdr-mods/settings.json`, "old settings");
    writeFileSync(`${home}/.local/state/herdr-mods/notifications.jsonl`, "old log");
    await start(1);
    await start(2);
    expect("The three folders move to herdr-kai, and a second start changes nothing",
      [read(".config/herdr-kai/settings.json"), read(".local/state/herdr-kai/notifications.jsonl"), existsSync(`${home}/.cache/herdr-kai`), existsSync(`${home}/.config/herdr-mods`)],
      ["old settings", "old log", true, false]);

    mkdirSync(`${home}/.config/herdr-mods`, { recursive: true });
    writeFileSync(`${home}/.config/herdr-mods/settings.json`, "stale");
    await start(3);
    expect("A herdr-kai folder already there is kept, and the old one left as it is",
      [read(".config/herdr-kai/settings.json"), read(".config/herdr-mods/settings.json")], ["old settings", "stale"]);

    env.XDG_STATE_HOME = `${home}/state`;
    env.XDG_CACHE_HOME = `${home}/cache`;
    for (const dir of ["state", "cache"]) mkdirSync(`${home}/${dir}/herdr-mods`, { recursive: true });
    await start(4);
    expect("The log and the downloads move where XDG_STATE_HOME and XDG_CACHE_HOME put them",
      [existsSync(`${home}/state/herdr-kai`), existsSync(`${home}/cache/herdr-kai`), existsSync(`${home}/state/herdr-mods`)], [true, true, false]);
    rmSync(home, { recursive: true, force: true });
  },

  async "folders-move-first"() {
    // Nothing under the new name is read or written before the move ends, or a file made there first stops the move
    //  and leaves the old folder behind.
    /** @type {(reply: { code: number, stdout: string, stderr: string }) => void} */
    let finish = () => {};
    hooks.exec = (command, args) => {
      if (command === "sh" && args[1].includes("herdr-mods")) return new Promise((resolve) => { finish = resolve; });

      return null;
    };
    files.set(SETTINGS, JSON.stringify({ version: 1, update_check: 12 }));
    const { readSettings, record } = await import(FOLDERS + "handoff.js");
    const { agentTable } = await import(FOLDERS + "agents.js");
    const { upgradeFiles } = await import(FOLDERS + "migrations.js");
    /** @type {string[]} */
    const done = [];
    const reads = [
      readSettings().then(() => done.push("settings")),
      agentTable().then(() => done.push("agents")),
      upgradeFiles().then(() => done.push("upgrade")),
    ];
    record({ kind: "toast" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect("Before the move ends nothing is read and nothing is logged", [done, logged.length], [[], 0]);

    finish({ code: 0, stdout: "", stderr: "" });
    await Promise.all(reads);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect("Once it ends the reads and the log go on", [done.sort(), logged.length], [["agents", "settings", "upgrade"], 1]);
  },

  async "no-proc-real"() {
    if (process.platform !== "linux") return;

    // The real process script, on a process whose values cannot be read (pid 1 is root's), as off Linux.
    const { agentSession } = await import(FOLDERS + "sessions.js");
    hooks.exec = (command, args) => {
      const reply = spawnSync(command, args, { encoding: "utf8" });
      return { code: reply.status ?? 1, stdout: reply.stdout, stderr: reply.stderr };
    };
    hooks.hc = () => ({ code: 0, stdout: JSON.stringify({ pid: process.pid, foreground: { pid: 1, name: "claude", argv: ["claude"], cwd: "/w" }, cwd: "/w", title: "x", status: { app: "claude-code" } }), stderr: "" });
    const found = await agentSession(null, "t1");
    expect("Values that cannot be read are stored as unknown, never as lacked", found && "env" in found, false);
  },

  async "renamed-keys"() {
    const store = await import(FOLDERS + "store.js");
    const { deleteFolder } = await import(FOLDERS + "menus.js");
    const start = (/** @type {Record<string, string>} */ folderBySpace) => {
      const data = { version: 4, list: [{ id: "f1", name: "work" }, { id: "f2", name: "home" }], folder_by_space: folderBySpace, archive: [], colors: {} };
      sharedState.set("space-folders", { [store.key(null)]: data });
      files.set(herdr.FOLDERS_FILE, JSON.stringify(data));
    };
    const stored = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return JSON.parse(files.get(herdr.FOLDERS_FILE)).folder_by_space;
    };

    start({ s1: "f1", s2: "f2" });
    deleteFolder(null, "f1");
    expect("Delete folder takes its spaces out of folder_by_space", await stored(), { s2: "f2" });

    const bar = await sidebar({});
    host.spaces = ["s1", "s2"].map((id) => ({ id, name: id, folder: "/w", machine: null, active: false, tabs: [] }));
    start({});
    bar.drop(0, "f2");
    expect("A space dropped on a folder is stored in folder_by_space", await stored(), { s1: "f2" });

    start({});
    bar.settle(host.spaces, host.spaces[1], { id: "s1", machine: null, folder: "f1" });
    expect("A space made from one in a folder joins it in folder_by_space", await stored(), { s2: "f1" });

    start({});
    sharedState.set("space-folders.new", { machine: null, id: "f2", before: ["s1"], until: Number.MAX_SAFE_INTEGER });
    bar.adopt(host.spaces, 0);
    expect("A new space made in a folder is stored in folder_by_space", await stored(), { s2: "f2" });

    const { agentSession } = await import(FOLDERS + "sessions.js");
    const chats = [{ id: "ses-1", directory: "/w", title: "fix bug" }, { id: "ses-2", directory: "/w", title: "other" }];
    hooks.exec = (command, args) => (command === "sh" && args[1].startsWith("pid=$1") ? { code: 0, stdout: "6\n-\n", stderr: "" } : { code: 0, stdout: JSON.stringify(chats), stderr: "" });
    hooks.hc = () => ({ code: 0, stdout: JSON.stringify({ pid: 5, foreground: { pid: 6, name: "opencode", argv: ["opencode"], cwd: "/w" }, cwd: "/w", title: "OC | fix bug", status: { app: "opencode" } }), stderr: "" });
    expect("OpenCode's chat is found by the title after its title_prefix", (await agentSession(null, "t1"))?.session, "ses-1");
  },

  async "privacy-combined"() {
    // What only the local build draws: the agents ring's popup, the Waiting and Recent activity views, and Edit folder's
    //  Inside folder choices, each with privacy on.
    sharedState.set("privacy", { on: true, at: 0 });
    const secret = /acme|blog|client|backend/;
    const agents = [agent(1, "working", "s1", "acme-api"), agent(2, "blocked", "s2", "blog"), agent(3, "idle", "s2", "blog")];
    await agentList(agents);
    const popup = gpui.text((await agentList([], { statsMenu: true })).root);
    expect("The ring's popup masks its By space rows and keeps the counts", [secret.test(popup), popup.includes("By space"), popup.includes("3 | agents")], [false, true, true]);
    sharedState.set("agents.waiting", { t2: 1 });
    sharedState.set("agents.sort", "grouped");
    const waiting = gpui.text((await agentList(agents)).root);
    sharedState.set("agents.sort", "recent");
    const recent = gpui.text((await agentList(agents)).root);
    expect("The Waiting group and Recent activity mask the names they draw", [secret.test(waiting), waiting.includes("Waiting"), secret.test(recent), recent.includes("Active now")], [false, true, false, true]);

    const store = await import(FOLDERS + "store.js");
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    const list = [{ id: "a", name: "client", folded: false }, { id: "b", name: "backend", folded: false, parent: "a" }, { id: "d", name: "infra", folded: false }];
    sharedState.set("space-folders", { [store.key(null)]: { version: 4, list, folder_by_space: {}, archive: [] } });
    const dialog = new EditDialog({ edit: "d", machine: null, fresh: false, overlay: "e" }, gpui.context());
    const choices = ["a", "b"].map((id) => gpui.text(gpui.byId(dialog.view(t), `folder-parent-${id}`))).join(" | ");
    expect("Edit folder's Inside folder choices mask each folder's name, kept apart by the path", [secret.test(choices), / \/ /.test(choices)], [false, true]);
    sharedState.set("privacy", { on: false, at: 0 });
    expect("With privacy off the choices show the names", gpui.text(gpui.byId(dialog.view(t), "folder-parent-b")), "client / backend");
  },

  async "privacy-mask"() {
    const { mask, maskInitial } = await import("../mods/tab-bar/privacy.js");
    const names = ["acme-api", "Draft the release post", "vps", "feat/login-limit"];
    const off = names.map(mask);
    sharedState.set("privacy", { on: true, at: 0 });
    const on = names.map(mask);
    expect("Off, a name shows as it is; on, each is 4 to 10 dots, the same name the same run, whatever its length", [
      off, on.every((s, i) => /^•{4,10}$/.test(s) && s === mask(names[i])), new Set(on.map((s) => s.length)).size > 1, maskInitial("A"), mask(""), mask(null),
    ], [names, true, true, "•", "", null]);
    sharedState.set("privacy", { on: true, at: 0, peek: true });
    expect("Peeking shows every name", [names.map(mask), maskInitial("A")], [names, "A"]);

    // Each mod that draws names, with privacy on: none of these names is drawn, and statuses and counts stay.
    sharedState.set("privacy", { on: true, at: 0 });
    const secret = /acme|Draft|release|vps|login|project|blog/;
    /** @param {string} where @param {any} tree @param {string[]} [kept] */
    const hides = (where, tree, kept = []) => {
      const drawn = gpui.text(tree);
      expect(`${where} masks every name and keeps ${kept.join(", ") || "its marks"}`, [secret.test(drawn), kept.filter((k) => !drawn.includes(k))], [false, []]);
    };

    const { default: TabBar } = await import("../mods/tab-bar/main.js");
    host.spaces = [{ id: "s1", name: "acme-api", active: true, tabs: [{ id: "a", active: true, named: true, name: "Draft the release post" }, { id: "b" }] }];
    host.panes = [{ pane: "p1", tab: "b", terminal: "t2", title: "login fix", program: { key: "claude", name: "acme" }, status: "working", focused: true, cwd: `${HOME}/project` }];
    host.agents = [{ address: "t2", tab: "b", status: "blocked", space_name: "acme-api" }];
    host.terminals = [{ address: "t2", labels: {} }];
    host.layout = { id: "root", children: [{ id: "view", active: "main" }, { id: "privacy" }] };
    const bar = new TabBar();
    bar.init({}, gpui.context());
    hides("The tab bar", bar.render(gpui.context()), ["!"]);

    const { default: PaneHead } = await import("../mods/pane-head/main.js");
    host.props = { pane: "p1" };
    const head = new PaneHead();
    head.init();
    hides("A pane header", head.render(gpui.context()));

    const { default: NewTab } = await import("../mods/new-tab/main.js");
    host.spaces = [{ id: "s1", name: "acme-api", folder: "/w/blog", machine: "vps", active: true, tabs: [] }];
    host.props = { overlay: "ov" };
    const menu = new NewTab();
    menu.init();
    hides("The new tab menu", menu.render(gpui.context()), ["New space"]);

    const { default: Toast } = await import("../mods/toast-filter/main.js");
    host.props = { overlay: "o", level: "warning", title: "acme-api", body: "Draft the release post" };
    hides("A toast", new Toast().draw(gpui.context()));
    host.props = { overlay: "o", level: "warning", title: "vps", body: "vps needs login; run hc machine login vps" };
    const copied = [];
    const cx = gpui.context();
    cx.write_to_clipboard = (/** @type {string} */ text) => { copied.push(text); };
    const login = new Toast();
    click(login.draw(cx), "toast-login-copy", cx);
    expect("A login toast shows its machine masked, and Copy still copies the real command", [/vps/.test(gpui.text(login.draw(cx))), copied], [false, ["hc machine login vps"]]);

    const { default: Agents } = await import("../mods/agent-list/main.js");
    host.agents = [
      { address: "vps/t1", space: "s1", space_name: "acme-api", status: "working", app: "claude-code", tab: "c1", seq: 1, title: "Draft the release post", program: { key: "claude", name: "Claude Code" } },
      { address: "t3", space: "s2", space_name: "blog", status: "blocked", app: "claude-code", tab: "c2", seq: 2, program: { key: "claude", name: "Claude Code" } },
    ];
    host.terminals = [{ address: "vps/t1", state: "live" }, { address: "t3", state: "live" }];
    host.spaces = [];
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    const list = Object.create(Agents.prototype);
    Object.assign(list, { listed: new Map(), folded: {}, changed: {}, active: new Set(), background: {}, workflows: { "vps/t1": [["login-review", "2/5"]] }, hot: null, hovered: null });
    sharedState.set("agents.pins", []);
    for (const sort of ["priority", "grouped", "folder"]) {
      sharedState.set("agents.sort", sort);
      sharedState.set("space.folders", { order: ["acme"], of: { s1: "acme" } });
      hides(`The agents list by ${sort}`, list.draw(gpui.context()), sort === "priority" ? ["Needs you", "Working", "2/5"] : ["2/5"]);
    }

    const bar2 = await sidebar({ space_git: "all" });
    const row = { w: { id: "s1", name: "acme-api", status: "blocked", tabs: [], active: false }, i: 0, g: { name: "blog", branch: "feat/login", ahead: 2, behind: 1, repo: "/r", linked: false }, tree: null, kids: 0, folder: null };
    hides("A space row", bar2.row(row, t), ["↑2", "↓1"]);
    hides("An archived row", bar2.archivedRow(null, { id: "a1", label: "acme-old", archived_at: 0 }, 8, t));
    const tile = gpui.text(bar2.row(row, t)).split(" | ")[0];
    expect("A space's avatar shows a dot for its initial", tile, "•");
  },

  async "privacy-frames"() {
    const { mask, animatePrivacy, ANIMATE_MS, FRAME_MS } = await import("../mods/tab-bar/privacy.js");
    const name = "Header mods: paths";
    const at = realNow();
    Date.now = () => at + shift;
    /** @param {boolean} on @param {number} share */
    const frame = (on, share) => {
      sharedState.set("privacy", { on, at });
      shift = share * ANIMATE_MS;
      return mask(name);
    };
    const dots = (() => { sharedState.set("privacy", { on: true, at: 0 }); return mask(name); })();
    const glyph = /[▖▗▘▙▚▛▜▝▞▟░▒▓]/;
    const onSweep = frame(true, 0.15), onRetype = frame(true, 0.75), onEnd = frame(true, 1);
    const offGrow = frame(false, 0.25), offSweep = frame(false, 0.85), offEnd = frame(false, 1);
    expect("On: glyphs cover the letters from the left at full length, then are retyped as dots from the left; off: the dots grow into glyphs, then the letters come back from the left", [
      onSweep.length === name.length && glyph.test(onSweep[0]) && onSweep.endsWith("paths"),
      onRetype.length < name.length && onRetype.length > dots.length && onRetype.startsWith("•") && glyph.test(onRetype.at(-1) ?? ""),
      onEnd,
      offGrow.length > dots.length && offGrow.length < name.length && glyph.test(offGrow),
      offSweep.length === name.length && offSweep.startsWith("Header") && glyph.test(offSweep.at(-1) ?? ""),
      offEnd,
    ], [true, true, dots, true, true, name]);

    const view = {}, cx = gpui.context();
    frame(true, 0.5);
    animatePrivacy(view, cx);
    animatePrivacy(view, cx);
    const during = cx.timers.map((timer) => timer.ms);
    cx.fireTimers();
    frame(true, 1.2);
    animatePrivacy(view, cx);
    expect("While a scramble runs a render asks for one frame 40ms on, once; after it, none", [during, cx.notified, cx.timers.length], [[FRAME_MS], 1, 0]);
    shift = 0;
  },

  async "privacy-cover"() {
    const { default: Privacy, COVER, HOLD_SHOT_MS, SHOT, SWEEP } = await import("../mods/privacy/main.js");
    /** @type {string[]} */
    const scripts = [];
    let shot = { code: 0, stdout: "mods/privacy/.shot-abc123.png\n", stderr: "" };
    hooks.exec = (command, args) => {
      if (command === "sh") { scripts.push(args[1]); return args[1] === SHOT ? shot : { code: 0, stdout: "", stderr: "" }; }
      ran.push([command, ...args]);
      return answer;
    };
    const stack = { id: "privacy-view", type: "stack", active: "view", children: [{ id: "view", type: "stack", active: "main", children: [{ id: "main" }, { id: "agent" }] }, { id: COVER }] };
    host.layout = { id: "root", children: [stack] };
    host.props = {};
    host.agents = [{ address: "t1", status: "blocked" }, { address: "t2", status: "working" }, { address: "t3", status: "working" }];
    const eye = new Privacy();
    const cx = gpui.context();
    host.commands.push("toggle");
    eye.init({}, cx);
    const swept = scripts.splice(0);
    await tick();
    const state = /** @type {any} */ (sharedState.get("privacy"));
    expect("The eye's start sweeps shots a quit left behind", swept, [SWEEP]);
    expect("The toggle key takes a shot first, turns names to dots at once, and shows it over the window before anything swaps", [scripts.splice(0), state.on, state.at > 0, opened.splice(0), actions.splice(0)], [
      [SHOT], true, true,
      [{ mod: "privacy", kind: "window", frame: "none", at: { x: 0, y: 0 }, width: 1, height: 1, props: { shot: "mods/privacy/.shot-abc123.png", at: state.at } }],
      [],
    ]);
    const hold = cx.timers.map((timer) => timer.ms);
    eye.release(cx);
    eye.pressed = 1;
    eye.release(cx);
    await tick();
    expect("A click while the switch runs is ignored", [scripts.splice(0), /** @type {any} */ (sharedState.get("privacy")).on], [[], true]);
    cx.fireTimers();
    expect("80ms later the cover takes the terminal's place under the shot, remembering what the stack showed", [hold.includes(HOLD_SHOT_MS), actions.splice(0), /** @type {any} */ (sharedState.get("privacy")).back], [
      true, [["layout.select", { stack: "privacy-view", child: COVER }]], "view",
    ]);
    stack.active = COVER;
    host.props = { cover: true };
    const drawn = gpui.text(new Privacy().render(cx));
    expect("The cover says what is hidden and counts the agents by status", ["Privacy mode", "need you", "working", "Show everything", "or hold the eye to peek · ⌘⇧H"].every((s) => drawn.includes(s)) && drawn.includes("2"), true);
    host.props = {};

    // Off: the same one step back, the terminal back under the shot.
    host.props = { cover: true };
    click(new Privacy().render(cx), "privacy-show", cx);
    click(new Privacy().render(cx), "privacy-show", cx);
    host.props = {};
    await tick();
    cx.fireTimers();
    expect("Show everything turns it off, once, the terminal back under a new shot", [scripts.splice(0), /** @type {any} */ (sharedState.get("privacy")).on, opened.splice(0).length, actions.splice(0)], [
      [SHOT], false, 1, [["layout.select", { stack: "privacy-view", child: "view" }]],
    ]);
    stack.active = "view";

    shot = { code: 127, stdout: "", stderr: "herdr-app: not found" };
    eye.pressed = 1;
    eye.release(cx);
    await tick();
    expect("Without the CLI the swap just happens, with no overlay", [opened.splice(0), actions.splice(0), /** @type {any} */ (sharedState.get("privacy")).on], [
      [], [["layout.select", { stack: "privacy-view", child: COVER }]], true,
    ]);

    // A restart while on: the layout came back with the terminal showing.
    stack.active = "view";
    new Privacy().init({}, gpui.context());
    expect("A start while on puts the cover back", actions.splice(0), [["layout.select", { stack: "privacy-view", child: COVER }]]);
  },

  async "privacy-shot"() {
    const { default: Privacy, HOLD_SHOT_MS, FADE_MS } = await import("../mods/privacy/main.js");
    hooks.exec = (command, args) => { ran.push([command, ...args]); return answer; };
    // A clock only `shift` moves, so a frame reads the fade at exactly the time it names.
    const at = realNow();
    Date.now = () => at + shift;
    host.props = { shot: "mods/privacy/.shot-abc123.png", at, overlay: "ov-shot" };
    const fade = new Privacy();
    const cx = gpui.context();
    fade.init({}, cx);
    /** @type {number[]} */
    const opacities = [];
    /** @type {number[]} */
    const closedAt = [];
    for (const ms of [0, HOLD_SHOT_MS, HOLD_SHOT_MS + FADE_MS / 2, HOLD_SHOT_MS + FADE_MS + 1]) {
      shift = ms;
      opacities.push(Math.round(gpui.byId(fade.render(cx), "privacy-shot").props.opacity * 100) / 100);
      cx.fireTimers();
      closedAt.push(closed.length);
    }
    shift = 0;
    expect("The shot's overlay holds 80ms, fades out over 480ms, then closes itself and deletes the shot", [opacities, closed.splice(0), ran.splice(0)], [
      [1, 1, 0.5, 0], ["ov-shot"], [["rm", "-f", `${HOME}/.config/herdr-app/mods/privacy/.shot-abc123.png`]],
    ]);
    expect("It stays open until the fade is over", closedAt, [0, 0, 0, 1]);
  },

  async "privacy-peek"() {
    const { default: Privacy, COVER, HOLD_MS } = await import("../mods/privacy/main.js");
    const { mask } = await import("../mods/privacy/privacy.js");
    hooks.exec = (command, args) => (command === "sh" ? { code: 1, stdout: "", stderr: "" } : null);
    const stack = { id: "privacy-view", type: "stack", active: COVER, children: [{ id: "view" }, { id: COVER }] };
    host.layout = { id: "root", children: [stack] };
    host.props = {};
    sharedState.set("privacy", { on: true, at: 0, back: "view" });
    const eye = new Privacy();
    const cx = gpui.context();
    eye.init({}, cx);
    const button = () => gpui.byId(eye.render(cx), "privacy-eye");
    button().handlers["on_mouse_down:left"]({}, cx);
    const waits = cx.timers.map((timer) => timer.ms);
    cx.fireTimers();
    const held = [mask("acme-api"), actions.splice(0)];
    button().handlers["on_mouse_up:left"]({}, cx);
    await tick();
    expect("Holding the eye 350ms while on shows the names and the terminal until it lets go, and letting go toggles nothing", [waits, held, mask("acme-api") === "acme-api", actions.splice(0), /** @type {any} */ (sharedState.get("privacy")).on], [
      [HOLD_MS], ["acme-api", [["layout.select", { stack: "privacy-view", child: "view" }]]], false, [["layout.select", { stack: "privacy-view", child: COVER }]], true,
    ]);
    button().handlers["on_mouse_down:left"]({}, cx);
    button().handlers["on_mouse_up:left"]({}, cx);
    await tick();
    cx.fireTimers();
    expect("A short press toggles instead", /** @type {any} */ (sharedState.get("privacy")).on, false);
  },

  async "snapshot-taken"() {
    // Every 30 minutes, an hour kept: two snapshots.
    const { world, snapshots, kept } = await snapshotWorld({ snapshot_every: 30, snapshot_keep: 1 });
    snapshotSpaces(world);
    const take = snapshots.startSnapshots(gpui.context(), () => {});
    for (const status of ["working", "blocked", "idle"]) {
      host.agents[0] = { ...host.agents[0], status };
      shift += 1000;
      await take();
    }
    const list = await snapshots.listSnapshots();
    expect("Snapshots are pruned to the hour kept, the newest staying", [kept().length, list.map((/** @type {any} */ x) => x.spaces[0].tabs[0].status)], [2, ["idle", "blocked"]]);

    shift += 1000;
    await take();
    expect("A snapshot of what did not change is not written", kept().length === 2 && (await snapshots.listSnapshots())[0].at === list[0].at, true);

    const [api, web] = list[0].spaces;
    /** @param {any} c */
    const tab = (c) => [c.id, c.name, c.cwd, c.agent, c.session, c.terminal, c.shell, c.status, c.background];
    expect("A snapshot keeps each space, and each tab with its agent's chat, shell, state and background work", [api.name, api.label, web.name, ...api.tabs.map(tab), ...web.tabs.map(tab)], [
      "api", "api", null,
      ["c1", null, "/w", "claude", "chat-1", "t1", 101, "idle", false], ["c2", "review", "/w", "codex", "chat-2", "t2", 102, "idle", true],
      ["c3", null, "/v", "claude", "chat-3", "t3", 103, "idle", false], ["c4", null, "/v", null, null, "t4", null, null, false],
    ]);
    expect("A snapshot's counts", snapshots.counts(list[0]).text, "2 spaces · 3 agents");
  },

  async "snapshot-offer"() {
    const { world, snapshots, kept } = await snapshotWorld({});
    snapshotSpaces(world);
    await snapshots.startSnapshots(gpui.context(), () => {})();
    /** @type {[number, number][]} */
    const offers = [];
    const start = async () => {
      const cx = gpui.context();
      shift += 1000;
      snapshots.startSnapshots(cx, (/** @type {number} */ lost, /** @type {number} */ missing) => offers.push([lost, missing]));
      cx.fireTimers();
      await cx.settle();
    };
    const taken = (await snapshots.listSnapshots())[0].at;

    reboot(world);
    await start();
    const lost = (await snapshots.listSnapshots()).filter((/** @type {any} */ x) => x.lost).map((/** @type {any} */ x) => x.at);
    const logs = logged.map((line) => JSON.parse(line)).filter((entry) => entry.kind === "snapshot-lost").map((entry) => [entry.snapshot, entry.missing]);
    expect("After a reboot a start offers the newest snapshot with agents, keeps it aside and logs it", [offers, lost, logs], [[[taken, 3]], [taken], [[taken, 3]]]);
    expect("The start took a snapshot of what the reboot left too, which holds no agent", [kept().length, snapshots.counts((await snapshots.listSnapshots())[0]).agents], [3, 0]);

    snapshots.decline(taken);
    offers.length = 0;
    await start();
    expect("Not now: that snapshot is not offered again", offers, []);

    // A chat closed while Herdr ran: its shell is still there, and the other agents run.
    snapshotSpaces(world);
    shift += 1000;
    await snapshots.startSnapshots(gpui.context(), () => {})();
    host.agents = host.agents.slice(1);
    world.terminals.t1 = { shell: 101, cwd: "/w" };
    await start();
    expect("A start offers nothing while the agents' shells are the ones of the snapshot", offers, []);
  },

  async "snapshot-restore"() {
    const { world, snapshots } = await snapshotWorld({});
    snapshotSpaces(world);
    await snapshots.startSnapshots(gpui.context(), () => {})();
    const [snapshot] = await snapshots.listSnapshots();

    // After the reboot `s1` has its first tab back as a bare shell, its Codex tab is gone, and so is `s2`.
    reboot(world);
    host.spaces = [{ ...host.spaces[0], tabs: [host.spaces[0].tabs[0]] }];
    host.panes = [{ tab: "c1", terminal: "t9", cwd: "/w" }];
    world.terminals = { t9: { shell: 909, cwd: "/w" } };
    host.terminals = [{ address: "t9", pid: 909, state: "live" }];
    const cx = gpui.context();
    await snapshots.restoreSnapshot(snapshot.at, cx);
    await cx.settle();
    const made = actions.filter(([name]) => name === "tab.new" || name === "space.new");
    expect("Restore types the chat into its own tab's bare shell, opens a gone tab and remakes a gone space, each through its provider", [world.sent, made, /** @type {any} */ (sharedState.get("space-folders.new")).tabs], [
      [["send", "t9", "cd -- '/w' && claude --resume chat-1"]],
      [["tab.new", { space: "s1", name: "review", folder: "/w", argv: ["codex", "resume", "chat-2"], focus: false }], ["space.new", { machine: "", folder: "/v", argv: ["claude", "--resume", "chat-3"] }]],
      [{ folder: "/v" }],
    ]);
    expect("Restore says how many agents come back, from what", notified.map((/** @type {any} */ toast) => [toast.title, toast.body]), [["Restoring 3 agents", "Snapshot: 2 spaces · 3 agents, 1 space made again."]]);

    // The resumed agents show up: the working one and the one that ran a shell get the mark, the idle one does not.
    world.terminals = { t9: { shell: 909, app: "claude-code", pid: 919, session: "chat-1", cwd: "/w" }, t10: { shell: 910, app: "codex", pid: 920, session: "chat-2", cwd: "/w" }, t11: { shell: 911, app: "claude-code", pid: 921, session: "chat-3", cwd: "/v" } };
    host.agents = [{ address: "t9", space: "s1", status: "idle" }, { address: "t10", space: "s1", status: "idle" }, { address: "t11", space: "s3", status: "idle" }];
    host.terminals = ["t9", "t10", "t11"].map((address) => ({ address, pid: world.terminals[address].shell, state: "live" }));
    cx.fireTimers();
    await cx.settle();
    const marks = /** @type {Record<string, any>} */ (sharedState.get("agents.continue") ?? {});
    expect("The agents cut off mid-turn are marked to continue", Object.entries(marks).map(([address, mark]) => [address, mark.why]), [["t9", "was working"], ["t10", "ran something in the background"]]);
  },

  async "snapshot-dialog"() {
    const { world, snapshots } = await snapshotWorld({});
    snapshotSpaces(world);
    await snapshots.startSnapshots(gpui.context(), () => {})();
    const [snapshot] = await snapshots.listSnapshots();
    reboot(world);
    const { SnapshotsDialog } = await import(FOLDERS + "dialogs.js");
    const cx = gpui.context();
    const dialog = new SnapshotsDialog({ overlay: "ov", lost: snapshot.at, missing: 3 }, cx);
    await cx.settle();
    const view = dialog.view(t);
    const shown = gpui.text(view);
    expect("The dialog leads with the lost agents and lists each snapshot with how many do not run", [shown.includes("3 agents are not running"), shown.includes("2 spaces · 3 agents"), shown.includes("3 not running"), Boolean(gpui.byId(view, `snapshot-restore-${snapshot.at}`))], [true, true, true, true]);

    click(view, "snapshots-lost-restore");
    expect("Restore hands the snapshot to the sidebar and closes the dialog", [sharedState.get("folders.job"), actions.at(-1), closed.at(-1)], [{ do: "snapshot-restore", at: snapshot.at }, ["folders.job", undefined], "ov"]);
    click(dialog.view(t), "snapshots-lost-later");
    expect("Not now declines that snapshot", sharedState.get("folders.snapshots"), { declined: snapshot.at });
    click(dialog.view(t), "snapshots-now");
    expect("Take one now asks the sidebar for one", actions.at(-1), ["folders.snapshot", undefined]);
  },

  async "continue-mark"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    host.terminals = [{ address: "t1", state: "live" }, { address: "t2", state: "live" }];
    host.layout = { id: "root", children: [] };
    const list = Object.create(Agents.prototype);
    Object.assign(list, { listed: new Map(), folded: {}, changed: {}, active: new Set(), background: {}, workflows: {}, hot: null, hovered: null });
    /** @param {string} status */
    const agentsOf = (status) => [
      { address: "t1", space: "s1", space_name: "api", status, app: "claude-code", tab: "c1", seq: 1 },
      { address: "t2", space: "s1", space_name: "api", status: "done", app: "claude-code", tab: "c2", seq: 2 },
    ];
    /** @param {any} root */
    const firstSection = (root) => [...gpui.walk(root)].find((el) => /^sec-/.test(el.props?.id ?? ""))?.props.id;

    host.agents = agentsOf("idle");
    sharedState.set("agents.continue", { t1: { why: "was working", at: Date.now() } });
    expect("An idle agent marked to continue sits in Needs you", [firstSection(list.draw(gpui.context())), host.order], ["sec-4", ["t1", "t2"]]);

    host.agents = agentsOf("working");
    list.draw(gpui.context());
    expect("Working right after its restore keeps the mark", Object.keys(/** @type {object} */ (sharedState.get("agents.continue"))), ["t1"]);

    shift += 20000;
    list.draw(gpui.context());
    expect("Working once settled drops the mark", sharedState.get("agents.continue"), {});
  },

  async "newline-value"() {
    // Another variable whose value holds a line starting with `CLAUDE_CONFIG_DIR=`, placed before the real one.
    const { found, home } = await agentUnder((home) => `bash -c 'f() ( exec env -i PATH="$PATH" NOTE="$(printf "x\\nCLAUDE_CONFIG_DIR=/spoof")" CLAUDE_CONFIG_DIR="$0/acct" sleep 30 ); f' '${home}'`, "acct");
    expect("The agent's own CLAUDE_CONFIG_DIR is read, not a line inside another value", [found?.session, found?.env], ["chat-1", { CLAUDE_CONFIG_DIR: `${home}/acct` }]);
  },
  async "env-file-restore"() {
    const { home, file, folder } = await envFolder('KEY_A="from file"\nCLAUDE_CONFIG_DIR=/file-acct\n', "a b");
    const { restore } = await import(FOLDERS + "restore.js");
    /**
     * @param {string} shell
     * @param {Record<string, string | null>} env
     * @param {string} mode
     */
    const started = async (shell, env, mode) => {
      envShell = shell;
      await restore(null, { id: "a1", name: null, label: "s", folder, at: 0, restore: null, color: null, pin: null, tabs: [{ name: null, cwd: "/", live: "/", agent: "claude", session: "chat-1", env }] }, mode);
      const argv = /** @type {any} */ (actions.at(-1)?.[1]).argv;
      // Herdr's `bash -ic '"$@"; exec "$0" -i' bash <argv>`, with a function of the agent's name from `~/.bashrc`, and a
      //  `claude` on the `PATH` for the shells that start it past any function.
      const script = 'claude() { echo "function ${CLAUDE_CONFIG_DIR-unset} ${KEY_A-unset} $*"; }; "$@"; echo "after ${KEY_A-unset}"';
      const reply = spawnSync("bash", ["-c", script, "bash", ...argv], { encoding: "utf8", env: { ...process.env, PATH: `${home}/bin:${process.env.PATH}`, CLAUDE_CONFIG_DIR: "/herdr" } });
      return [argv, reply.stdout.trim()];
    };
    const read = `set -a && . '${file}' && set +a`;
    expect("Restore reads the folder's file first; a resumed chat keeps its own account, a new one takes the file's", [
      await started("bash", { CLAUDE_CONFIG_DIR: "/acct c" }, "resume"), await started("bash", { CLAUDE_CONFIG_DIR: null }, "resume"), await started("bash", { CLAUDE_CONFIG_DIR: null }, "new"),
    ], [
      [["eval", `(${read} && CLAUDE_CONFIG_DIR='/acct c' claude --resume chat-1)`], "function /acct c from file --resume chat-1\nafter unset"],
      [["eval", `(${read} && (unset CLAUDE_CONFIG_DIR; claude --resume chat-1))`], "function unset from file --resume chat-1\nafter unset"],
      [["eval", `(unset CLAUDE_CONFIG_DIR; ${read} && claude)`], "function /file-acct from file \nafter unset"],
    ]);
    const sourced = ["sh", "-c", 'set -a && . "$1" && set +a && shift && exec "$@"', "sh", file];
    expect("fish starts it through sh, the chat's values inside the file's for a resume and outside for a new chat", [
      await started("fish", { CLAUDE_CONFIG_DIR: "/acct c" }, "resume"), await started("fish", { CLAUDE_CONFIG_DIR: "/acct c" }, "new"),
    ], [
      [[...sourced, "env", "CLAUDE_CONFIG_DIR=/acct c", "claude", "--resume", "chat-1"], "binary /acct c from file --resume chat-1\nafter unset"],
      [["env", "CLAUDE_CONFIG_DIR=/acct c", ...sourced, "claude"], "binary /file-acct from file \nafter unset"],
    ]);
    // Qwen Code has no `continue`, so its tab with no chat starts a new one, which takes the file's account.
    writeFileSync(file, "QWEN_HOME=/file-acct\n");
    writeFileSync(`${home}/bin/qwen`, '#!/bin/sh\necho "qwen ${QWEN_HOME-unset} $*"\n', { mode: 0o755 });
    envShell = "bash";
    await restore(null, { id: "a1", name: null, label: "s", folder, at: 0, restore: null, color: null, pin: null, tabs: [{ name: null, cwd: "/", live: "/", agent: "qwen", session: null, env: { QWEN_HOME: null } }] }, "resume");
    const qwen = /** @type {any} */ (actions.at(-1)?.[1]).argv;
    const ran = spawnSync("bash", ["-c", '"$@"', "bash", ...qwen], { encoding: "utf8", env: { ...process.env, PATH: `${home}/bin:${process.env.PATH}` } });
    expect("A tab with no chat to go back to starts a new one, on the file's account", ran.stdout.trim(), "qwen /file-acct");
    writeFileSync(file, 'KEY_A="from file"\n');
    expect("A new chat whose tab stored an account keeps it when the file sets none", await started("bash", { CLAUDE_CONFIG_DIR: "/acct c" }, "new"), [
      ["eval", `(export CLAUDE_CONFIG_DIR='/acct c'; ${read} && claude)`], "function /acct c from file \nafter unset",
    ]);
    rmSync(home, { recursive: true, force: true });
  },

  async "env-file-quote"() {
    const { home, file, folder } = await envFolder("KEY_A=quoted\n", "it's");
    const { restore } = await import(FOLDERS + "restore.js");
    await restore(null, { id: "a1", name: null, label: "s", folder, at: 0, restore: null, color: null, pin: null, tabs: [{ name: null, cwd: "/", live: "/", agent: "claude", session: "chat-1", env: {} }] }, "resume");
    const argv = /** @type {any} */ (actions.at(-1)?.[1]).argv;
    const reply = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", env: { ...process.env, PATH: `${home}/bin:${process.env.PATH}` } });
    expect("A file whose path holds a quote is read through sh, even under bash", [argv[0], reply.stdout.trim()], ["sh", "binary unset quoted --resume chat-1"]);
    const { newSpaceIn } = await import(FOLDERS + "rules.js");
    await newSpaceIn(null, folder);
    const space = /** @type {any} */ (actions.at(-1)?.[1]).argv;
    const shell = spawnSync("bash", ["-c", '"$@"', "bash", ...space], { encoding: "utf8", env: { ...process.env, SHELL: `${home}/bin/fake-shell` } });
    expect("A new space's file whose path holds a quote is read through sh, even under bash", [space[0], shell.stdout.trim()], ["sh", "fake shell quoted -i"]);
    rmSync(home, { recursive: true, force: true });
  },

  async "env-file-space"() {
    const { home, file, folder } = await envFolder('KEY_A="from file"\n', "a b");
    const { newSpaceIn } = await import(FOLDERS + "rules.js");
    /** @param {string} shell */
    const opened = async (shell) => {
      envShell = shell;
      sharedState.delete("space-folders.new");
      await newSpaceIn(null, folder);
      const args = /** @type {any} */ (actions.at(-1)?.[1]);
      // Herdr's wrapper, its `exec "$0" -i` standing for the shell the tab shows, here with no startup files, which
      //  would win over the file (see `shellArgv`).
      const script = '"$@"; exec "$0" -c \'echo "shell ${KEY_A-unset}"\'';
      const reply = spawnSync("bash", ["-c", script, "bash", ...args.argv], { encoding: "utf8", env: { ...process.env, SHELL: `${home}/bin/fake-shell` } });
      return [args.folder, args.argv, reply.stdout.trim()];
    };
    expect("A new space's first shell keeps the file's values, in bash after Herdr's exec and elsewhere in a shell under sh", [await opened("bash"), await opened("fish")], [
      [home, ["eval", `set -a && . '${file}' && set +a`], "shell from file"],
      [home, ["sh", "-c", 'set -a && . "$1" && set +a && exec "${SHELL:-/bin/sh}" -i', "sh", file], "fake shell from file -i\nshell unset"],
    ]);
    expect("The machine is asked for its shell before the new space is marked for the folder", markedBeforeShell, false);
    rmSync(home, { recursive: true, force: true });
  },

  async "env-file-missing"() {
    const { home, folder } = await envFolder(null, "gone");
    const { restore } = await import(FOLDERS + "restore.js");
    const { newSpaceIn } = await import(FOLDERS + "rules.js");
    /** @param {string | null} agent */
    const entry = (agent) => ({ id: "a1", name: null, label: "s", folder, at: 0, restore: null, color: null, pin: null, tabs: [{ name: null, cwd: "/", live: "/", agent, session: agent && "chat-1" }] });
    const stopped = [await restore(null, entry("claude"), "resume"), actions.length];
    await newSpaceIn(null, folder);
    expect("A missing file stops a restore and a new space, each with a toast naming it", [...stopped, actions.length, notified.map((/** @type {any} */ toast) => toast.body)], [
      false, 0, 0, Array(2).fill("~/gone/acme.env is not a readable file. Fix it in Edit folder."),
    ]);
    expect("A space with no agent restores without reading it", [await restore(null, entry(null), "resume"), actions.length], [true, 1]);
    rmSync(home, { recursive: true, force: true });

    const locked = await envFolder("KEY_A=1\n", "locked");
    chmodSync(locked.file, 0);
    expect("A file with no read permission stops a restore too", [await restore(null, entry("claude"), "resume"), notified.at(-1)?.body], [false, "~/locked/acme.env is not a readable file. Fix it in Edit folder."]);
    rmSync(locked.home, { recursive: true, force: true });
  },

  async "env-file-dialog"() {
    const { home, folder } = await envFolder("KEY_A=1\n", "a b");
    const store = await import(FOLDERS + "store.js");
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    const cx = gpui.context();
    const dialog = new EditDialog({ edit: folder, machine: null, fresh: false, overlay: "e" }, cx);
    /** @param {string} value */
    const saved = async (value) => {
      dialog.problem = null;
      dialog.env.set_value(value);
      dialog.saveFolder(cx);
      await cx.settle();
      return [dialog.problem, store.folders(null).list[0].env];
    };
    expect("Edit folder refuses a bare name and a path that is no file, and saves a readable file", [await saved("acme.env"), await saved(`${home}/none.env`), await saved(`${home}/a b`), await saved("~/a b/acme.env"), await saved("")], [
      ["Environment file takes a full path, starting with /, ~ or a path variable.", "~/a b/acme.env"], [`${home}/none.env is not a readable file.`, "~/a b/acme.env"],
      [`${home}/a b is not a readable file.`, "~/a b/acme.env"], [null, "~/a b/acme.env"], [null, null],
    ]);
    expect("Edit folder shows the field", gpui.text(dialog.view(t)).includes("Environment file"), true);
    await saved("~/a b/acme.env");
    const again = new EditDialog({ edit: folder, machine: null, fresh: false, overlay: "e" }, cx);
    expect("Edit folder opens with the stored file", again.env.value(), "~/a b/acme.env");
    dialog.path.set_value("");
    expect("A folder with no start folder still has its file checked", await saved(`${home}/none.env`), [`${home}/none.env is not a readable file.`, "~/a b/acme.env"]);
    dialog.focused = "match";
    dialog.editKey({ key: "tab", modifiers: { shift: false } }, cx);
    dialog.env.type("~/a b/ac", cx);
    await cx.settle();
    expect("Tab reaches the field, and typing in it offers the file", [dialog.focused, dialog.hints, gpui.text(dialog.view(t)).includes("~/a b/acme.env")], ["env", ["~/a b/acme.env"], true]);
    rmSync(home, { recursive: true, force: true });
  },

  async "env-file-vars"() {
    const { home, folder } = await envFolder("KEY_A=1\n", "a b");
    const store = await import(FOLDERS + "store.js");
    const { envFile } = await import(FOLDERS + "rules.js");
    const { EditDialog } = await import(FOLDERS + "dialogs.js");
    // Saving reads the file back, so the variable goes into the file as well as the shared state.
    const data = { ...store.folders(null), path_vars: { ACME: "~/a b" } };
    sharedState.set("space-folders", { [store.key(null)]: data });
    files.set(herdr.FOLDERS_FILE, JSON.stringify(data));
    const cx = gpui.context();
    const dialog = new EditDialog({ edit: folder, machine: null, fresh: false, overlay: "e" }, cx);
    /** @param {string} value */
    const saved = async (value) => {
      dialog.problem = null;
      dialog.env.set_value(value);
      dialog.saveFolder(cx);
      await cx.settle();
      return [dialog.problem, store.folders(null).list[0].env];
    };
    expect("Edit folder saves a file named from a path variable, and names a variable that is not there", [await saved("{NOPE}/acme.env"), await saved("{ACME}/none.env"), await saved("{ACME}/acme.env")], [
      ['{NOPE} is not a path variable: name its folder under "path_vars" in ~/.config/herdr-kai/folders.json.', "~/a b/acme.env"],
      ["{ACME}/none.env is not a readable file.", "~/a b/acme.env"], [null, "{ACME}/acme.env"],
    ]);
    expect("A variable that is not there is named inside a full path too", (await saved("~/{NOPE}/acme.env"))[0],
      '{NOPE} is not a path variable: name its folder under "path_vars" in ~/.config/herdr-kai/folders.json.');
    expect("Restore and a new space read the file through the variable", await envFile(null, folder), `${home}/a b/acme.env`);
    store.folders(null).path_vars = {};
    expect("A variable dropped from path_vars later is named in the toast", [await envFile(null, folder), notified.at(-1)?.body],
      [false, '{ACME} is not a path variable: name its folder under "path_vars" in ~/.config/herdr-kai/folders.json. Fix it in Edit folder.']);
    store.folders(null).path_vars = { ACME: "~/a b" };
    dialog.env.emit("focus", cx);
    dialog.env.type("{ACME}/ac", cx);
    await cx.settle();
    expect("Typing after a variable offers the file, variable kept, and the help names the variables",
      [dialog.hints, gpui.text(dialog.view(t)).includes("Only the path is saved. Type { for a path variable.")], [["{ACME}/acme.env"], true]);
    rmSync(home, { recursive: true, force: true });
  },

  async "sort-inner"() {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    const { default: Agents } = await import("../mods/agent-list/main.js");
    /**
     * @param {string} address
     * @param {string} space
     * @param {string} status
     * @param {number} seq
     */
    const agent = (address, space, status, seq) => ({ address, space, space_name: space, tab: address, status, seq, app: "x", program: { key: "x", name: "X" }, title: "", focused: false });
    host.agents = [agent("a1", "s1", "idle", 1), agent("a2", "s1", "working", 2), agent("a3", "s1", "blocked", 3), agent("a4", "s1", "idle", 4), agent("b1", "s2", "idle", 5), agent("b2", "s2", "done", 6)];
    host.terminals = host.agents.map((a) => ({ address: a.address, state: "live", labels: {} }));
    const list = Object.create(Agents.prototype);
    // a4 changed state after a1, so it comes first among the idle ones.
    const changed = Object.fromEntries(host.agents.map((a) => [a.address, { s: a.status, at: a.address === "a4" ? 2000 : 1000 }]));
    Object.assign(list, { listed: new Map(), hot: null, hovered: null, background: {}, workflows: {}, folded: {}, changed, active: new Set() });
    const order = () => [...gpui.walk(list.draw(gpui.context()))].map((el) => el.props?.id ?? "").filter((id) => /^(ag-[ab][0-9]$|sp-|fo-)/.test(id)).map((id) => id.replace(/^ag-/, "")).join(" ");
    sharedState.set("agents.sort", "grouped");
    const off = order();
    sharedState.set("agents.sort.inner", "priority");
    expect("Grouped by space keeps each space's section and orders its agents by priority only with the switch on", [off, order()], ["sp-s1 a1 a2 a3 a4 sp-s2 b1 b2", "sp-s1 a3 a2 a4 a1 sp-s2 b2 b1"]);
    sharedState.set("agents.sort", "folder");
    sharedState.set("space.folders", { order: ["work"], of: { s1: "work", s2: "work" } });
    const folderOn = order();
    const walked = host.order.join(" ");
    sharedState.set("agents.sort.inner", null);
    expect("Grouped by folder orders a folder's agents across its spaces by priority only with the switch on", [order(), folderOn], ["fo-work a1 a2 a3 a4 b1 b2", "fo-work a3 b2 a2 a4 b1 a1"]);
    expect("The next and previous agent keys walk the folder view in the order it draws", walked, "a3 b2 a2 a4 b1 a1");

    host.props = { sortMenu: true, overlay: "o" };
    const row = () => gpui.byId(list.draw(gpui.context()), "sort-inner");
    const marked = () => [...gpui.walk(row())].some((el) => el.props?.icon === "mods/workspace-chrome/check.svg");
    sharedState.set("agents.sort.inner", null);
    click(list.draw(gpui.context()), "sort-inner");
    const on = sharedState.get("agents.sort.inner");
    const said = row().props.accessibility_label;
    const markedOn = marked();
    click(list.draw(gpui.context()), "sort-inner");
    const markedOff = marked();
    sharedState.set("agents.sort", "priority");
    expect("The switch shows its check mark only while it is on", [markedOn, markedOff], [true, false]);
    expect("The switch turns on and off and keeps the popup open; under Priority it is dim and does nothing", [on, sharedState.get("agents.sort.inner"), closed, row().props.text_color, Boolean(row().handlers.on_click)], ["priority", null, [], "theme.dim", false]);
    expect("A screen reader hears whether the switch is on", [said, row().props.accessibility_label], ["Priority inside groups: on", "Priority inside groups: off"]);
    sharedState.set("agents.sort.inner", "priority");
    const mark = [...gpui.walk(row())].find((el) => el.props?.icon === "mods/workspace-chrome/check.svg");
    expect("Under Priority the check mark is dim too", mark?.props.text_color, "theme.dim");
  },

  async "waiting-follows-agent"() {
    const { default: Agents } = await import("../mods/agent-list/main.js");
    /** @param {string} address @param {string} [app] */
    const agent = (address, app = "claude-code") => ({ address, space: "s1", space_name: "s1", status: "idle", app, tab: `c-${address}`, seq: 1 });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    sharedState.set("agents.sort", "priority");
    sharedState.set("agents.pins", []);
    const list = Object.create(Agents.prototype);
    Object.assign(list, { listed: new Map(), folded: {}, changed: {}, active: new Set(), background: {}, workflows: {}, hot: null, hovered: null });
    const cx = gpui.context();
    const marked = () => Object.keys(sharedState.get("agents.waiting") ?? {}).sort();
    /** Draws the list after `ms` more, its terminal t1 running `app` (null: back to its shell). @param {number} ms @param {string | null} app */
    const after = (ms, app) => {
      shift += ms;
      host.agents = [...(app ? [agent("t1", app)] : []), agent("t2")];
      host.terminals = [{ address: "t1", state: "live" }, { address: "t2", state: "live" }];
      list.draw(cx);
    };

    sharedState.set("agents.waiting", { t1: 1, t2: 1 });
    after(0, "claude-code");
    after(1000, null);
    expect("An agent marked Waiting that just quit to its shell keeps its mark for a moment", marked(), ["t1", "t2"]);
    after(1000, "codex");
    after(5000, "codex");
    expect("An agent back in its terminal within the moment keeps the mark, whichever agent it is", marked(), ["t1", "t2"]);

    after(0, null);
    const timer = cx.timers.find((t) => !t.cancelled);
    shift += 2000;
    const notified = cx.notified;
    cx.fireTimers();
    expect("The list draws again when the moment ends, with no other change to draw it", [timer?.ms, cx.notified - notified], [2000, 1]);
    list.draw(cx);
    expect("A terminal left without an agent for the moment loses its mark, the other agent's mark stays", marked(), ["t2"]);
    after(1000, "opencode");
    expect("The next agent started in that terminal is not waiting", marked(), ["t2"]);

    sharedState.set("agents.waiting", { t1: 1, t2: 1 });
    after(0, null);
    after(3000, "claude-code");
    expect("An agent started after the moment, with nothing drawn in between, finds the mark gone", marked(), ["t2"]);
    sharedState.set("agents.waiting", {});
    shift = 0;
  },

  async "agent-waiting"() {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    const { default: Agents } = await import("../mods/agent-list/main.js");
    const agent = (/** @type {string} */ address, /** @type {string} */ status, /** @type {number} */ seq) => ({ address, space: "s1", space_name: "api", status, app: "claude-code", seq });
    host.agents = [agent("t1", "blocked", 1), agent("t2", "idle", 2)];
    host.terminals = host.agents.map(({ address }) => ({ address, state: "live" }));
    const cx = gpui.context();
    /** @type {((cx: any) => void)[]} */
    const every = [];
    cx.timer.every = (/** @type {number} */ _ms, /** @type {(cx: any) => void} */ fn) => { every.push(fn); return { cancel() {} }; };
    const list = new Agents();
    list.init(null, cx);
    /** @param {any} root */
    const groups = (root) => ["pinned", "sec-4", "sec-1", "waiting"].filter((id) => gpui.byId(root, id));
    const row = gpui.byId(list.draw(cx), "ag-t1");
    row.handlers.on_hover(true, cx);
    row.handlers["on_mouse_down:right"]({}, cx);
    host.props = { .../** @type {any} */ (opened[0]).props, overlay: "m" };
    const menu = new Agents();
    menu.init(null, cx);
    click(menu.draw(cx), "agent-waiting", cx);
    host.props = {};
    const marked = list.draw(cx);
    expect("Waiting for a reply moves the agent out of Needs you into a Waiting group, folded at first", [closed, Object.keys(sharedState.get("agents.waiting") ?? {}), groups(marked), Boolean(gpui.byId(marked, "ag-t1"))], [["m"], ["t1"], ["sec-1", "waiting"], false]);
    click(marked, "waiting", cx);
    const unfolded = list.draw(cx);
    expect("The marked row shows its time, not the pin button its hover left behind", [Boolean(gpui.byId(unfolded, "when-t1")), Boolean(gpui.byId(unfolded, "pin-t1"))], [true, false]);
    click(unfolded, "waiting", cx);

    host.agents = [agent("t1", "working", 1), agent("t2", "idle", 2)];
    const answered = groups(list.draw(cx));
    expect("The mark goes once the agent works again", [Object.keys(sharedState.get("agents.waiting") ?? {}), answered], [[], ["sec-1"]]);

    sharedState.set("agents.waiting", { t2: 1 });
    host.agents = [agent("t1", "working", 1), agent("t2", "working", 2)];
    for (const run of every) run(cx);
    expect("An agent answered while the list is not drawn loses its mark too", sharedState.get("agents.waiting"), {});

    /** @param {Record<string, any>[]} terminals */
    const headerBlocked = (terminals) => {
      host.terminals = terminals;
      const header = gpui.byId(list.draw(cx), "waiting");
      return [...gpui.walk(header)].some((element) => element.props?.text_color === "theme.blocked");
    };
    host.agents = [agent("t1", "blocked", 1), agent("t2", "idle", 2)];
    sharedState.set("agents.waiting", { t1: 1 });
    const live = [{ address: "t1", state: "live" }, { address: "t2", state: "live" }];
    expect("The folded Waiting header marks a sub-agent that needs you, never the agent's own question", [headerBlocked(live), headerBlocked([...live, { address: "t3", parent: "t1", state: "live", status: "blocked" }])], [false, true]);

    sharedState.set("agents.waiting", { t2: 1 });
    host.terminals = [{ address: "t1", state: "live" }, { address: "t2", state: "exited" }];
    list.draw(cx);
    expect("An ended agent loses its mark", sharedState.get("agents.waiting"), {});

    host.agents = [agent("t1", "idle", 1), agent("t2", "idle", 2)];
    host.terminals = live;
    sharedState.set("agents.pins", ["t1"]);
    sharedState.set("agents.waiting", { t1: Date.now() - 2 * 3600000, "box/t9": 1 });
    click(list.draw(cx), "waiting", cx);
    list.draw(cx);
    const parked = list.draw(cx);
    expect("A marked agent leaves Pinned, comes last in the agent order and counts from the mark; its opened group stays open, and a machine not heard from keeps its marks", [groups(parked), host.order, gpui.text(gpui.byId(parked, "when-t1")), Object.keys(sharedState.get("agents.waiting") ?? {})], [["sec-1", "waiting"], ["t2", "t1"], "2h", ["t1", "box/t9"]]);

    sharedState.set("agents.sort", "grouped");
    sharedState.set("agents.pins", []);
    const bySpace = list.draw(cx);
    sharedState.set("agents.pins", ["t1"]);
    host.props = { agentMenu: "t1", overlay: "m" };
    const menuOf = new Agents();
    menuOf.init(null, cx);
    const ticked = [...gpui.walk(menuOf.draw(cx))].some((el) => el.props?.icon === "mods/workspace-chrome/check.svg");
    host.props = {};
    sharedState.set("agents.sort", "priority");
    expect("Grouped by space, the open Waiting group shows its count and the row its space; the menu ticks Waiting for a reply", [gpui.text(gpui.byId(bySpace, "waiting")), gpui.text(gpui.byId(bySpace, "ag-t1")), ticked], ["Waiting | 1", "t1 | api | 2h", true]);

    /** @param {string} id */
    const pick = (id) => {
      host.props = { agentMenu: "t1", overlay: "m" };
      const popup = new Agents();
      popup.init(null, cx);
      click(popup.draw(cx), id, cx);
      host.props = {};
      return [sharedState.get("agents.pins"), Object.keys(sharedState.get("agents.waiting") ?? {})];
    };
    expect("The menu unpins, pins and clears the mark", [pick("agent-pin"), pick("agent-pin"), pick("agent-waiting")], [[[], ["t1", "box/t9"]], [["t1"], ["t1", "box/t9"]], [["t1"], ["box/t9"]]]);

    host.agents = [agent("t1", "idle", 1), agent("k", "blocked", 3)];
    host.terminals = [{ address: "t1", state: "live" }, { address: "k", parent: "t1", state: "live", status: "blocked" }];
    sharedState.set("agents.pins", ["k"]);
    sharedState.set("agents.waiting", { k: 1 });
    const pinnedAndMarked = groups(list.draw(cx));
    sharedState.set("agents.pins", []);
    expect("A marked sub-agent keeps its row in Waiting once unpinned", [pinnedAndMarked, groups(list.draw(cx))], [["sec-4", "waiting"], ["sec-4", "waiting"]]);
    /** @param {[string, string, number][]} states */
    const seen = (states) => list.track(states.map(([address, status, since], i) => ({ ...agent(address, status, 10 + i), since })), Date.now());
    sharedState.set("agents.waiting", {});
    seen([["w1", "blocked", 100], ["w2", "blocked", 100], ["w3", "idle", 100], ["w4", "working", 100], ["w5", "idle", 100]]);
    sharedState.set("agents.waiting", { w1: 1, w2: 1, w3: 1, w4: 1, w5: 1 });
    seen([["w1", "blocked", 300], ["w2", "idle", 300], ["w3", "done", 300], ["w4", "done", 300], ["w5", "idle", 100]]);
    expect("Unseen work clears a mark (a new question, a new finish); a dismissed question, a turn already running and no change keep it", Object.keys(sharedState.get("agents.waiting") ?? {}), ["w2", "w4", "w5"]);

    sharedState.set("agents.waiting", {});
    host.agents = [{ ...agent("t1", "blocked", 1), since: 100 }];
    host.terminals = [{ address: "t1", state: "live" }];
    list.changed = { t1: { s: "blocked", at: Date.now() - 5 * 3600000 } };
    expect("An entry stored before `since` was kept keeps its time on the row", gpui.text(gpui.byId(list.draw(cx), "when-t1")), "5h");
  },

  async "agent-waiting-folder"() {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
    const { default: Agents } = await import("../mods/agent-list/main.js");
    const agent = (/** @type {string} */ address, /** @type {string} */ space) => ({ address, space, space_name: `${space}-name`, status: "idle", app: "claude-code", tab: `c-${address}`, seq: 1 });
    host.agents = [agent("t1", "s1"), agent("t2", "s1"), agent("t3", "s2")];
    host.terminals = host.agents.map(({ address }) => ({ address, state: "live" }));
    host.layout = {};
    sharedState.set("space.folders", { order: ["work", "home"], of: { s1: "work", s2: "home" } });
    sharedState.set("agents.sort", "folder");
    sharedState.set("agents.pins", []);
    sharedState.set("agents.waiting", { t2: Date.now() - 2 * 3600000 });
    const list = Object.create(Agents.prototype);
    // Waiting opened by hand, home folded: both keys must outlive `prune`.
    Object.assign(list, { listed: new Map(), folded: { waiting: false, "fo-home": true, gone: true }, changed: {}, active: new Set(), background: {}, workflows: {}, hot: null, hovered: null });
    const root = list.draw(gpui.context());
    // Each row under the group header drawn above it.
    /** @type {Record<string, string[]>} */
    const under = {};
    let head = "";
    for (const element of gpui.walk(root)) {
      const id = element.props?.id ?? "";
      if (/^(fo-|waiting$|pinned$)/.test(id)) under[(head = id)] = [];
      else if (/^ag-/.test(id) && head) under[head].push(id.slice(3));
    }
    expect("Grouped by folder, a waiting agent leaves its folder's group for Waiting at the bottom, comes last in the agent order, and the fold keys of both stay",
      [under, host.order, list.folded], [{ "fo-work": ["t1"], "fo-home": [], waiting: ["t2"] }, ["t1", "t3", "t2"], { waiting: false, "fo-home": true }]);
    expect("Grouped by folder, a waiting row names its space and counts from the mark", [gpui.text(gpui.byId(root, "ag-t2")).includes("s1-name"), gpui.text(gpui.byId(root, "when-t2"))], [true, "2h"]);
  },

  async "agent-recent"() {
    const noon = new Date(2026, 5, 15, 12).getTime();
    Date.now = () => noon;
    const minute = 60000;
    /** @type {Record<string, string>} */
    const stored = {
      changed: JSON.stringify({ t2: { s: "idle", at: noon - 10 * minute }, t3: { s: "blocked", at: noon - 2 * 1440 * minute }, t4: { s: "idle", at: noon - 2 * 1440 * minute }, t5: { s: "idle", at: noon - 120 * minute } }),
      folded: JSON.stringify({ "rec-older": false }),
    };
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (/** @type {string} */ key) => stored[key] ?? null, setItem: (/** @type {string} */ key, /** @type {string} */ value) => { stored[key] = value; } } });
    const { default: Agents } = await import("../mods/agent-list/main.js");
    const agent = (/** @type {string} */ address, /** @type {string} */ status, /** @type {number} */ seq) => ({ address, space: `s${seq}`, space_name: `api${seq}`, status, app: "claude-code", seq });
    host.agents = [agent("t4", "idle", 1), agent("t1", "working", 2), agent("t2", "idle", 3), agent("t3", "blocked", 4), agent("t5", "idle", 5)];
    host.terminals = host.agents.map(({ address }) => ({ address, state: "live" }));
    sharedState.set("agents.busy", ["t3"]);
    const cx = gpui.context();
    // The 1s checks that run while the list is not drawn.
    /** @type {(() => void)[]} */
    const everySecond = [];
    cx.timer.every = (/** @type {number} */ ms, /** @type {() => void} */ fn) => {
      if (ms === 1000) everySecond.push(fn);
      return { cancel() {} };
    };
    host.props = { sortMenu: true, overlay: "s" };
    const menu = new Agents();
    menu.init(null, cx);
    const sortMenu = menu.draw(cx);
    const icon = [...gpui.walk(gpui.byId(sortMenu, "sort-recent"))].find((element) => element.kind === "svg")?.props.icon;
    click(sortMenu, "sort-recent", cx);
    host.props = {};
    expect("The sort menu offers Recent activity with its own icon, and picks it", [sharedState.get("agents.sort"), closed, icon], ["recent", ["s"], "mods/agent-list/history.svg"]);

    // With no fold stored, Earlier starts folded.
    const { folded } = stored;
    delete stored.folded;
    const fresh = new Agents();
    fresh.init(null, gpui.context());
    const freshIds = [...gpui.walk(fresh.draw(cx))].map((element) => element.props?.id);
    stored.folded = folded;
    expect("Earlier starts folded", [freshIds.includes("rec-older"), freshIds.includes("ag-t4")], [true, false]);

    const list = new Agents();
    list.init(null, cx);
    const root = list.draw(cx);
    const ids = [...gpui.walk(root)].map((element) => element.props?.id).filter((id) => /^(rec-|ag-t)/.test(id ?? ""));
    expect("Recent activity puts working and busy agents first, newest first, then by last change, in Active now, Last hour, Today and Earlier, whose opened fold is kept", [ids, JSON.parse(stored.folded)], [["rec-now", "ag-t3", "ag-t1", "rec-hour", "ag-t2", "rec-today", "ag-t5", "rec-older", "ag-t4"], { "rec-older": false }]);
    expect("Its rows name their space and its section heads their count", [gpui.text(gpui.byId(root, "ag-t2")).includes("api3"), gpui.text(gpui.byId(root, "rec-now"))], [true, "Active now | 2"]);
    click(root, "ag-sort", cx);
    const buttonIcon = [...gpui.walk(gpui.byId(root, "ag-sort"))].find((element) => element.kind === "svg")?.props.icon;
    const nowColor = gpui.byId(root, "rec-now").kids[0].props.text_color;
    expect("The sort button shows Recent activity's icon and opens a menu tall enough for four sorts and the Priority inside groups switch; Active now is in the working color", [buttonIcon, /** @type {any} */ (opened.at(-1)).height, nowColor], ["mods/agent-list/history.svg", 175, "theme.working"]);

    // The section an agent's row is drawn under, and the section heads in order.
    const sectionOf = (/** @type {any} */ view, /** @type {string} */ address) => {
      let section = null;
      for (const element of gpui.walk(view)) {
        const id = element.props?.id ?? "";
        if (id.startsWith("rec-")) section = id;
        if (id === `ag-${address}`) return section;
      }
      return null;
    };
    const heads = (/** @type {any} */ view) => [...gpui.walk(view)].map((element) => element.props?.id ?? "").filter((id) => id.startsWith("rec-"));
    sharedState.set("agents.busy", []);
    const ended = list.draw(cx);
    // t3's `since` moves with no change of state, which rewrites its stored entry.
    host.agents = [agent("t4", "working", 1), { ...agent("t3", "blocked", 2), since: 7 }, agent("t2", "done", 3), agent("t1", "working", 4), agent("t5", "idle", 5)];
    host.terminals = [...host.agents.map(({ address }) => ({ address, state: "live" })), { address: "t6", parent: "t4", state: "live", status: "blocked" }, { address: "t7", parent: "t2", state: "live", status: "working" }];
    const kids = list.draw(cx);
    expect("An agent whose shell just ended moves to Last hour, not by its older stop, and stays there when its entry is rewritten; a working agent whose sub-agent asks, and a finished one whose sub-agent works, stay in Active now; no section is drawn twice", [sectionOf(ended, "t3"), sectionOf(kids, "t3"), sectionOf(kids, "t4"), sectionOf(kids, "t2"), heads(kids)], ["rec-hour", "rec-hour", "rec-now", "rec-now", ["rec-now", "rec-hour", "rec-today"]]);
    expect("Past Active now, a row shows the time since it was last active, not since its older stop", gpui.text(gpui.byId(ended, "ag-t3")).includes("<1m"), true);

    sharedState.set("agents.sort", "priority");
    expect("By priority, the same row still shows the time in its state", gpui.text(gpui.byId(list.draw(cx), "when-t3")), "2d");
    sharedState.set("agents.sort", "recent");
    list.changed.t5 = { s: "idle", at: noon + 5000 };
    expect("A change stamped ahead of this clock (another machine's) splits no section", heads(list.draw(cx)), ["rec-now", "rec-hour"]);

    // Two agents finish 10 minutes apart while the list is not drawn (the inbox shows) and a third keeps working; it is drawn again 2 hours later.
    host.agents = [agent("t4", "working", 1), agent("t1", "working", 4), agent("t5", "working", 5)];
    host.terminals = host.agents.map(({ address }) => ({ address, state: "live" }));
    list.draw(cx);
    const offScreen = (/** @type {number} */ at, /** @type {string} */ address) => {
      Date.now = () => at;
      host.agents = host.agents.map((a) => (a.address === address ? { ...a, status: "idle" } : a));
      for (const fn of everySecond) fn();
    };
    offScreen(noon + 10 * minute, "t1");
    offScreen(noon + 20 * minute, "t4");
    Date.now = () => noon + 120 * minute;
    const back = list.draw(cx);
    const order = [...gpui.walk(back)].map((element) => element.props?.id ?? "").filter((id) => /^(rec-|ag-t)/.test(id));
    expect("Agents that finished while the list was not drawn keep when they finished, latest first; one in Active now shows the time in its state", [order, gpui.text(gpui.byId(back, "ag-t1")).includes("1h"), gpui.text(gpui.byId(back, "ag-t5")).includes("2h")], [["rec-now", "ag-t5", "rec-today", "ag-t4", "ag-t1"], true, true]);

    // t1's shell ends while the list is not drawn, then Herdr restarts; t4's state changed after its stamp.
    host.agents = [agent("t4", "idle", 1), agent("t1", "idle", 4)];
    host.terminals = host.agents.map(({ address }) => ({ address, state: "live" }));
    sharedState.set("agents.busy", ["t1"]);
    Date.now = () => noon + 130 * minute;
    for (const fn of everySecond) fn();
    sharedState.set("agents.busy", []);
    Date.now = () => noon + 140 * minute;
    for (const fn of everySecond) fn();
    const restarted = new Agents();
    restarted.init(null, gpui.context());
    restarted.changed.t4.at = noon + 145 * minute;
    Date.now = () => noon + 150 * minute;
    const afterRestart = [...gpui.walk(restarted.draw(cx))].map((element) => element.props?.id ?? "").filter((id) => /^(rec-|ag-t)/.test(id));
    expect("When an activity ended is kept across a restart, and a later change of state wins over it", afterRestart, ["rec-hour", "ag-t4", "ag-t1"]);

    // t1's shell ends while Herdr is closed: the stored busy list still names it until the first read of the footers.
    stored.changed = JSON.stringify({ t1: { s: "idle", at: noon - 2 * 1440 * minute } });
    sharedState.set("agents.busy", ["t1"]);
    hooks.hc = () => ({ code: 0, stdout: "", stderr: "" });
    host.agents = [agent("t1", "idle", 4)];
    host.terminals = [{ address: "t1", state: "live" }];
    const reopened = new Agents();
    reopened.init(null, gpui.context());
    reopened.draw(cx);
    const readFooters = async () => {
      /** @type {Promise<void>[]} */
      const reads = [];
      reopened.readBackground(/** @type {any} */ ({ spawn: (/** @type {any} */ job) => reads.push(job(cx)) }));
      await Promise.all(reads);
    };
    await readFooters();
    const afterReopen = heads(reopened.draw(cx));
    // Then a shell starts and ends after the start: that end is still dated.
    hooks.hc = () => ({ code: 0, stdout: `> done\n${"─".repeat(20)}\n⏵⏵ auto mode on · 1 shell\n`, stderr: "" });
    await readFooters();
    reopened.draw(cx);
    hooks.hc = () => ({ code: 0, stdout: "", stderr: "" });
    await readFooters();
    expect("A shell that ended while Herdr was closed is not dated as ending now; one that ends after the start is", [afterReopen, heads(reopened.draw(cx))], [["rec-older"], ["rec-hour"]]);
  },
};

const only = process.argv[2];
if (only) {
  await CASES[only]();
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
  process.exit(0);
}

const failed = [];
for (const name of Object.keys(CASES)) {
  const reply = spawnSync(process.execPath, [fileURLToPath(import.meta.url), name], { encoding: "utf8" });
  if (reply.status !== 0) failed.push(`${name}:\n${reply.stderr || reply.stdout}`);
}

if (failed.length) {
  console.error(`mods: ${failed.length} case(s) failed\n${failed.join("\n")}`);
  process.exit(1);
}

console.log(`mods: ${Object.keys(CASES).length} cases pass`);
