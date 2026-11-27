import type { MessageImage, Summary } from "./client-types.js";

export function compactHeaderPath(path: string, homeDirectory: string): string {
  const displayed = path === homeDirectory
    ? "~"
    : path.startsWith(`${homeDirectory}/`)
      ? `~/${path.slice(homeDirectory.length + 1)}`
      : path;
  if (displayed.length <= 48) return displayed;

  const prefix = displayed.startsWith("~/") ? "~/" : displayed.startsWith("/") ? "/" : "";
  const parts = displayed.slice(prefix.length).split("/").filter(Boolean);
  return parts.length > 2 ? `${prefix}…/${parts.slice(-2).join("/")}` : displayed;
}

export function formatTokenCountInThousands(tokens: number): string {
  if (tokens === 0) return "0";
  const thousands = tokens / 1_000;
  const display = thousands < 100 ? Math.floor(thousands * 10) / 10 : Math.round(thousands);
  return display.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

export function formatDuration(milliseconds: number): string {
  return milliseconds < 1_000
    ? `${milliseconds}ms`
    : `${(milliseconds / 1_000).toFixed(milliseconds < 10_000 ? 1 : 0)}s`;
}

export function taskRuntime(task: { durationMs?: number; startedAt: string }, now = Date.now()): number {
  return task.durationMs ?? Math.max(0, now - Date.parse(task.startedAt));
}

export function formatTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

/** Disclosure label for a compact banner's recorded summary, like a tool's output line. */
export function formatCompactionResultLabel(summary: string): string {
  const lines = summary.split("\n").length;
  const tokens = Math.ceil(summary.length / 4);
  // en-US grouping matches the banner's own token counts, which are rendered server-side.
  return `Compaction result · ${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"} · ≈${tokens.toLocaleString("en-US")} tokens`;
}

export function relativeTime(value: string, now = Date.now()): string {
  const seconds = Math.round((new Date(value).getTime() - now) / 1_000);
  const unit: Intl.RelativeTimeFormatUnit = Math.abs(seconds) < 60
    ? "second"
    : Math.abs(seconds) < 3_600
      ? "minute"
      : Math.abs(seconds) < 86_400
        ? "hour"
        : "day";
  const divisor = unit === "second" ? 1 : unit === "minute" ? 60 : unit === "hour" ? 3_600 : 86_400;
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.round(seconds / divisor), unit);
}

export function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong";
}

/** Where the browser loads an image from: inline base64, or the session's stored-image route. */
export function imageSource(sessionId: string, image: MessageImage): string {
  return "ref" in image
    ? `/api/sessions/${sessionId}/images/${image.ref}`
    : `data:${image.mediaType};base64,${image.data}`;
}

export function filterSessionSummaries(summaries: Summary[], query: string): Summary[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return summaries;
  return summaries.filter((summary) => [summary.title, summary.id, summary.preview, String(summary.messageCount)]
    .some((value) => value.toLocaleLowerCase().includes(needle)));
}

export interface PromptFileReference {
  start: number;
  end: number;
  path: string;
}

export function promptFileReferenceAt(input: string, caret: number): PromptFileReference | null {
  if (caret < 0 || caret > input.length) return null;
  const match = input.slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/);
  if (!match || match[1] === undefined) return null;
  const start = caret - match[1].length - 1;
  let end = caret;
  while (end < input.length && !/\s/.test(input[end]!)) end += 1;
  return { start, end, path: match[1] };
}

export function replacePromptFileReference(
  input: string,
  reference: PromptFileReference,
  path: string,
): { value: string; caret: number } {
  const replacement = `@${path}`;
  return {
    value: `${input.slice(0, reference.start)}${replacement}${input.slice(reference.end)}`,
    caret: reference.start + replacement.length,
  };
}

export type GitCommandRequest =
  | { kind: "git-view"; view: "diff" | "show" | "status" }
  | { kind: "commit"; push: boolean };

export interface GitCommandSuggestion {
  value: string;
  description: string;
}

export const GIT_COMMAND_SUGGESTIONS: GitCommandSuggestion[] = [
  { value: "/git diff", description: "Show unstaged working-tree changes" },
  { value: "/git show", description: "Show the latest commit" },
  { value: "/git status", description: "Show working-tree status" },
  { value: "/git commit", description: "Commit current changes" },
  { value: "/git commit push", description: "Commit current changes and push" },
];

export interface SkillSuggestion {
  value: string;
  description: string;
}

/** Session skills matching the typed slash command, with built-in name collisions dropped. */
export function skillCommandSuggestions(
  skills: readonly { name: string; description: string }[],
  typed: string,
  commands: readonly { name: string }[],
): SkillSuggestion[] {
  const prefix = typed.startsWith("/") ? typed : `/${typed}`;
  return skills
    .filter((skill) => `/${skill.name}`.startsWith(prefix))
    .filter((skill) => !commands.some((command) => command.name === `/${skill.name}`))
    .map((skill) => ({ value: `/${skill.name}`, description: skill.description }));
}

export function gitCommandSuggestions(input: string): GitCommandSuggestion[] | null {
  const value = input.trimStart();
  if (!/^\/git(?:\s|$)/i.test(value)) return null;
  const typed = value.replace(/\s+/g, " ").replace(/\s+$/, "").toLowerCase();
  return GIT_COMMAND_SUGGESTIONS.filter((suggestion) => suggestion.value.startsWith(typed));
}

export const PLUGIN_COMMAND_SUGGESTIONS: { value: string; description: string }[] = [
  { value: "/plugin marketplace add", description: "Add a marketplace from owner/repo, a URL, or a directory" },
  { value: "/plugin marketplace add anthropics/claude-plugins-official", description: "Add the official marketplace" },
  { value: "/plugin marketplace list", description: "List added marketplaces" },
  { value: "/plugin marketplace update", description: "Refetch every added marketplace" },
  { value: "/plugin marketplace remove", description: "Drop a marketplace by name" },
  { value: "/plugin list", description: "List plugins the marketplaces publish" },
  { value: "/plugin install", description: "Show the plan for installing a plugin" },
  { value: "/plugin installed", description: "List installed plugins and their enable state" },
  { value: "/plugin update", description: "Report drift for every installed plugin" },
  { value: "/plugin uninstall", description: "Remove an installed plugin" },
  { value: "/plugin remove", description: "Alias of /plugin uninstall" },
  { value: "/plugin delete", description: "Alias of /plugin uninstall" },
  { value: "/plugin enable", description: "Turn an installed plugin back on" },
  { value: "/plugin disable", description: "Switch an installed plugin off" },
];

export function pluginCommandSuggestions(input: string): { value: string; description: string }[] | null {
  const value = input.trimStart();
  if (!/^\/plugin(?:\s|$)/i.test(value)) return null;
  const typed = value.replace(/\s+/g, " ").replace(/\s+$/, "").toLowerCase();
  return PLUGIN_COMMAND_SUGGESTIONS.filter((suggestion) => suggestion.value.startsWith(typed));
}

export const GOAL_COMMAND_SUGGESTIONS: { value: string; description: string }[] = [
  { value: "/goal", description: "Set a goal the model keeps working toward" },
  { value: "/goal clear", description: "Clear the active goal without starting a turn" },
];

export function goalCommandSuggestions(input: string): { value: string; description: string }[] | null {
  const value = input.trimStart();
  if (!/^\/goal(?:\s|$)/i.test(value)) return null;
  const typed = value.replace(/\s+/g, " ").replace(/\s+$/, "").toLowerCase();
  return GOAL_COMMAND_SUGGESTIONS.filter((suggestion) => suggestion.value.startsWith(typed));
}

export const COMPACT_COMMAND_SUGGESTIONS: { value: string; description: string }[] = [
  { value: "/compact", description: "Summarize model context while keeping the full transcript" },
  { value: "/compact on", description: "Re-enable auto-compaction for this session" },
  { value: "/compact off", description: "Disable auto-compaction for this session" },
];

export function compactCommandSuggestions(input: string): { value: string; description: string }[] | null {
  const value = input.trimStart();
  if (!/^\/compact(?:\s|$)/i.test(value)) return null;
  const typed = value.replace(/\s+/g, " ").replace(/\s+$/, "").toLowerCase();
  return COMPACT_COMMAND_SUGGESTIONS.filter((suggestion) => suggestion.value.startsWith(typed));
}

/** Composer indicator label: whole minutes since the goal was set. */
export function goalButtonLabel(goalSetAt: string | undefined, now: number = Date.now()): string {
  const minutes = goalSetAt ? Math.max(0, Math.floor((now - Date.parse(goalSetAt)) / 60_000)) : 0;
  return `GOAL(${minutes}m)`;
}

export function parseGitCommand(command: string): GitCommandRequest | null {
  const parts = command.trim().split(/\s+/);
  if (parts[0]?.toLowerCase() !== "/git") return null;
  const subcommand = parts[1]?.toLowerCase();
  if (subcommand === "diff" || subcommand === "show" || subcommand === "status") {
    return parts.length === 2 ? { kind: "git-view", view: subcommand } : null;
  }
  if (subcommand === "commit") {
    const argument = parts.slice(2).join(" ").trim().toLowerCase();
    if (argument && argument !== "push") return null;
    return { kind: "commit", push: argument === "push" };
  }
  return null;
}
