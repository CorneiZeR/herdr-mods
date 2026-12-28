// Types shared by the folders mod's modules, for the type check only.

// Herdr's `theme()` names every color as a plain string; each one is a `#rrggbb` or `#rrggbbaa` value.
/** @typedef {Record<string, import("gpui-kit").Color>} Theme */

// A machine's folders file, as `readFolders` in `store.js` returns it; space ids are as that machine knows them.
/**
 * @typedef {{ id: string, name: string, folded: boolean, color?: string | null, path?: string | null,
 *   match?: string | null, restore?: string | null, env?: string | null, parent?: string,
 *   agent?: string | null, agent_start?: string | null }} Folder
 * @typedef {{ name: string | null, cwd: string | null, live: string | null, agent: string | null,
 *   session: string | null, env?: Record<string, string | null> }} ArchivedTab
 * @typedef {{ id: string, name: string | null, label: string, folder: string | null, archived_at: number,
 *   restore: string | null, color: string | null, pin: string | null, tabs: ArchivedTab[] }} Archived
 * @typedef {{ list: Folder[], folder_by_space: Record<string, string>, archive: Archived[], colors?: Record<string, string>,
 *   pins?: Record<string, string>, restores?: Record<string, string>, path_vars?: Record<string, string>,
 *   version?: number }} Folders
 */

// A snapshot of what was open, one file each (see `snapshots.js`): every space with its tabs as an archive records them,
//  and for each tab its `id`, `terminal`, the pid of its agent's `shell`, Herdr's `status` for the agent then and
//  whether it still ran something in the `background`. `lost` marks a copy kept aside after a loss.
/**
 * @typedef {ArchivedTab & { id: string, terminal: string | null, shell: number | null, status: string | null,
 *   background: boolean }} SnapshotTab
 * @typedef {{ id: string, machine: string | null, name: string | null, label: string, folder: string | null,
 *   restore: string | null, color: string | null, pin: string | null, tabs: SnapshotTab[] }} SnapshotSpace
 * @typedef {{ version: number, at: number, spaces: SnapshotSpace[], lost?: boolean }} Snapshot
 */

// An agent entry, from `providers/` or the user's `agents.json`, as Agent commands in the README describes it.
/**
 * @typedef {{ run: string | string[], session: string, folder?: string, title?: string, title_prefix?: string,
 *   pick?: "title", where?: Record<string, unknown> }} AgentFind
 * @typedef {{ type?: string, match?: string[], fresh: string[], resume?: string[], continue?: string[],
 *   env?: string[], find?: AgentFind }} Agent
 */

// A terminal as `terminals()` lists it and `hc get` prints it.
/** @typedef {ReturnType<typeof import("herdr").terminals>[number]} Terminal */

// The agent running in front in a terminal and its chat, as `agentSession` in `sessions.js` finds it.
/**
 * @typedef {{ agent: string, session: string | null, cwd: string | null, shell: number, guessed: boolean,
 *   env?: Record<string, string | null> }} Session
 */

export {};
