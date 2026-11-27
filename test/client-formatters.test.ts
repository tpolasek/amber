import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPACT_COMMAND_SUGGESTIONS,
  compactCommandSuggestions,
  compactHeaderPath,
  formatCompactionResultLabel,
  filterSessionSummaries,
  formatDuration,
  formatTokenCountInThousands,
  GIT_COMMAND_SUGGESTIONS,
  gitCommandSuggestions,
  GOAL_COMMAND_SUGGESTIONS,
  goalButtonLabel,
  goalCommandSuggestions,
  imageSource,
  messageFrom,
  parseGitCommand,
  PLUGIN_COMMAND_SUGGESTIONS,
  pluginCommandSuggestions,
  promptFileReferenceAt,
  replacePromptFileReference,
  skillCommandSuggestions,
  taskRuntime,
} from "../src/client-formatters.js";
import { BUILT_IN_COMMANDS, builtInCommand } from "../src/built-in-commands.js";

test("classifies built-in commands that can run during a response", () => {
  assert.deepEqual(
    BUILT_IN_COMMANDS.filter((command) => command.runsDuringResponse).map((command) => command.name),
    ["/add-dir", "/remove-dir", "/btw", "/usage", "/goal", "/search", "/tasks"],
  );
  assert.equal(builtInCommand(" /USAGE ")?.runsDuringResponse, true);
  assert.equal(builtInCommand("/BTW what happened")?.name, "/btw");
  assert.equal(builtInCommand("/GOAL clear")?.name, "/goal");
  assert.equal(builtInCommand("/SEARCH router test")?.runsDuringResponse, true);
  assert.equal(builtInCommand("/goal make the tests pass")?.runsDuringResponse, true);
  assert.equal(builtInCommand("/compact")?.runsDuringResponse, false);
  assert.equal(builtInCommand("/compact off")?.runsDuringResponse, true);
  assert.equal(builtInCommand(" /COMPACT  ON ")?.runsDuringResponse, true);
  assert.equal(builtInCommand("/compact forever")?.runsDuringResponse, false);
  assert.equal(builtInCommand("/compact off now")?.runsDuringResponse, false);
  assert.equal(builtInCommand("/bashes")?.name, "/tasks");
  assert.equal(builtInCommand("ordinary message"), undefined);
});

test("compacts header paths while preserving useful trailing directories", () => {
  assert.equal(compactHeaderPath("/Users/amber", "/Users/amber"), "~");
  assert.equal(compactHeaderPath("/Users/amber/code/project", "/Users/amber"), "~/code/project");
  assert.equal(
    compactHeaderPath("/Users/amber/a-very-long-directory-name/another-long-directory/packages/client", "/Users/amber"),
    "~/…/packages/client",
  );
  assert.equal(
    compactHeaderPath("/srv/a-very-long-directory-name/another-long-directory/packages/server", "/Users/amber"),
    "/…/packages/server",
  );
});

test("formats client counts, durations, runtimes, and errors", () => {
  assert.equal(formatTokenCountInThousands(0), "0");
  assert.equal(formatTokenCountInThousands(12_345), "12.3");
  assert.equal(formatDuration(750), "750ms");
  assert.equal(formatDuration(1_250), "1.3s");
  assert.equal(taskRuntime({ startedAt: "2026-01-01T00:00:00.000Z" }, Date.parse("2026-01-01T00:00:02.000Z")), 2_000);
  assert.equal(taskRuntime({ startedAt: "2026-01-01T00:00:00.000Z", durationMs: 500 }, 0), 500);
  assert.equal(messageFrom(new Error("Broken")), "Broken");
  assert.equal(messageFrom("Broken"), "Something went wrong");
  assert.equal(imageSource("amber.session.id", { mediaType: "image/png", data: "aGVsbG8=" }), "data:image/png;base64,aGVsbG8=");
  assert.equal(
    imageSource("amber.session.id", { mediaType: "image/jpeg", ref: `${"a".repeat(64)}.jpg` }),
    `/api/sessions/amber.session.id/images/${"a".repeat(64)}.jpg`,
  );
});

test("filters the archive by session metadata as content results load", () => {
  const summaries = [
    { id: "alpha", title: "Release checklist", updatedAt: "2026-01-01T00:00:00.000Z", messageCount: 3, preview: "ship it" },
    { id: "beta", title: "Notes", updatedAt: "2026-01-01T00:00:00.000Z", messageCount: 12, preview: "unrelated musings" },
  ];
  assert.deepEqual(filterSessionSummaries(summaries, "").map((s) => s.id), ["alpha", "beta"]);
  assert.deepEqual(filterSessionSummaries(summaries, "release").map((s) => s.id), ["alpha"]);
  assert.deepEqual(filterSessionSummaries(summaries, "MUSINGS").map((s) => s.id), ["beta"]);
  assert.deepEqual(filterSessionSummaries(summaries, "beta").map((s) => s.id), ["beta"]);
  assert.deepEqual(filterSessionSummaries(summaries, "12").map((s) => s.id), ["beta"]);
  assert.deepEqual(filterSessionSummaries(summaries, "missing"), []);
});

test("labels the compaction result disclosure with its size", () => {
  assert.equal(formatCompactionResultLabel("summary"), "Compaction result · 1 line · ≈2 tokens");
  assert.equal(formatCompactionResultLabel("a\nb\nc"), "Compaction result · 3 lines · ≈2 tokens");
  assert.equal(formatCompactionResultLabel("x".repeat(4_000)), "Compaction result · 1 line · ≈1,000 tokens");
});

test("suggests supported /git parameters as the command is typed", () => {
  assert.equal(gitCommandSuggestions("/commit"), null);
  assert.equal(gitCommandSuggestions("/g"), null);
  assert.equal(gitCommandSuggestions("/gitignore"), null);
  assert.deepEqual(gitCommandSuggestions("/git"), GIT_COMMAND_SUGGESTIONS);
  assert.deepEqual(gitCommandSuggestions("/git "), GIT_COMMAND_SUGGESTIONS);
  assert.deepEqual(gitCommandSuggestions("  /Git"), GIT_COMMAND_SUGGESTIONS);
  assert.deepEqual((gitCommandSuggestions("/git d") ?? []).map((item) => item.value), ["/git diff"]);
  assert.deepEqual((gitCommandSuggestions("/git show") ?? []).map((item) => item.value), ["/git show"]);
  assert.deepEqual(
    (gitCommandSuggestions("/git commit") ?? []).map((item) => item.value),
    ["/git commit", "/git commit push"],
  );
  assert.deepEqual((gitCommandSuggestions("/git commit p") ?? []).map((item) => item.value), ["/git commit push"]);
  assert.deepEqual(gitCommandSuggestions("/git log"), []);
});

test("suggests /plugin subcommands as the command is typed", () => {
  assert.equal(pluginCommandSuggestions("/plug"), null);
  assert.equal(pluginCommandSuggestions("/plugins"), null);
  assert.equal(pluginCommandSuggestions("/install"), null);
  assert.deepEqual(pluginCommandSuggestions("/plugin"), PLUGIN_COMMAND_SUGGESTIONS);
  assert.deepEqual(pluginCommandSuggestions("/plugin  "), PLUGIN_COMMAND_SUGGESTIONS);
  assert.deepEqual(pluginCommandSuggestions("  /Plugin"), PLUGIN_COMMAND_SUGGESTIONS);
  assert.deepEqual(
    (pluginCommandSuggestions("/plugin marketplace ") ?? []).map((item) => item.value),
    PLUGIN_COMMAND_SUGGESTIONS.filter((item) => item.value.startsWith("/plugin marketplace")).map((item) => item.value),
  );
  assert.deepEqual((pluginCommandSuggestions("/plugin en") ?? []).map((item) => item.value), ["/plugin enable"]);
  assert.deepEqual((pluginCommandSuggestions("/plugin rem") ?? []).map((item) => item.value), ["/plugin remove"]);
  assert.deepEqual((pluginCommandSuggestions("/plugin del") ?? []).map((item) => item.value), ["/plugin delete"]);
  assert.deepEqual(
    (pluginCommandSuggestions("/plugin marketplace u") ?? []).map((item) => item.value),
    ["/plugin marketplace update"],
  );
  // The verb the user is typing sorts ahead of the longer word it prefixes.
  assert.deepEqual(
    (pluginCommandSuggestions("/plugin install") ?? []).map((item) => item.value),
    ["/plugin install", "/plugin installed"],
  );
  assert.deepEqual(
    (pluginCommandSuggestions("/plugin marketplace add") ?? []).map((item) => item.value),
    ["/plugin marketplace add", "/plugin marketplace add anthropics/claude-plugins-official"],
  );
  assert.deepEqual(pluginCommandSuggestions("/plugin install slack"), []);
});

test("suggests /goal clear while the command is typed", () => {
  assert.equal(goalCommandSuggestions("/goa"), null);
  assert.equal(goalCommandSuggestions("/goalist"), null);
  assert.deepEqual(goalCommandSuggestions("/goal"), GOAL_COMMAND_SUGGESTIONS);
  assert.deepEqual(goalCommandSuggestions("  /Goal "), GOAL_COMMAND_SUGGESTIONS);
  assert.deepEqual((goalCommandSuggestions("/goal c") ?? []).map((item) => item.value), ["/goal clear"]);
  assert.deepEqual((goalCommandSuggestions("/goal clear") ?? []).map((item) => item.value), ["/goal clear"]);
  assert.deepEqual(goalCommandSuggestions("/goal done"), []);
});

test("suggests /compact on and /compact off while the command is typed", () => {
  assert.equal(compactCommandSuggestions("/comp"), null);
  assert.equal(compactCommandSuggestions("/compaction"), null);
  assert.deepEqual(compactCommandSuggestions("/compact"), COMPACT_COMMAND_SUGGESTIONS);
  assert.deepEqual(compactCommandSuggestions("  /Compact "), COMPACT_COMMAND_SUGGESTIONS);
  assert.deepEqual((compactCommandSuggestions("/compact o") ?? []).map((item) => item.value), ["/compact on", "/compact off"]);
  assert.deepEqual((compactCommandSuggestions("/compact of") ?? []).map((item) => item.value), ["/compact off"]);
  assert.deepEqual((compactCommandSuggestions("/compact OFF") ?? []).map((item) => item.value), ["/compact off"]);
  assert.deepEqual(compactCommandSuggestions("/compact now"), []);
});

test("labels the goal button with whole minutes since the goal was set", () => {
  const now = Date.parse("2026-09-15T12:30:00.000Z");
  assert.equal(goalButtonLabel("2026-09-15T12:30:00.000Z", now), "GOAL(0m)");
  assert.equal(goalButtonLabel("2026-09-15T12:25:30.000Z", now), "GOAL(4m)");
  assert.equal(goalButtonLabel("2026-09-15T10:00:00.000Z", now), "GOAL(150m)");
  assert.equal(goalButtonLabel("2026-09-15T12:35:00.000Z", now), "GOAL(0m)");
  assert.equal(goalButtonLabel(undefined, now), "GOAL(0m)");
});

test("suggests session skills as slash commands without built-in collisions", () => {
  const skills = [
    { name: "commit", description: "Commit current changes" },
    { name: "review-pr", description: "Review a pull request" },
    { name: "ns:deploy", description: "Deploy the app" },
  ];
  const commands = [{ name: "/commit" }, { name: "/tasks" }];

  assert.deepEqual(skillCommandSuggestions(skills, "/", commands), [
    { value: "/review-pr", description: "Review a pull request" },
    { value: "/ns:deploy", description: "Deploy the app" },
  ]);
  assert.deepEqual(skillCommandSuggestions(skills, "/c", commands), []);
  assert.deepEqual(skillCommandSuggestions(skills, "/rev", []), [
    { value: "/review-pr", description: "Review a pull request" },
  ]);
  assert.deepEqual(skillCommandSuggestions(skills, "/ns:", commands), [
    { value: "/ns:deploy", description: "Deploy the app" },
  ]);
  assert.deepEqual(skillCommandSuggestions(skills, "commit", commands), []);
});

test("parses /git subcommands into views and commit requests", () => {
  assert.deepEqual(parseGitCommand("/git diff"), { kind: "git-view", view: "diff" });
  assert.deepEqual(parseGitCommand("  /Git   SHOW  "), { kind: "git-view", view: "show" });
  assert.deepEqual(parseGitCommand("/git status"), { kind: "git-view", view: "status" });
  assert.deepEqual(parseGitCommand("/git commit"), { kind: "commit", push: false });
  assert.deepEqual(parseGitCommand("/git commit push"), { kind: "commit", push: true });
  assert.deepEqual(parseGitCommand("/Git COMMIT Push"), { kind: "commit", push: true });
  assert.equal(parseGitCommand("/git"), null);
  assert.equal(parseGitCommand("/git log"), null);
  assert.equal(parseGitCommand("/git diff --cached"), null);
  assert.equal(parseGitCommand("/git commit amend"), null);
  assert.equal(parseGitCommand("/commit diff"), null);
});

test("finds and replaces the file reference at the prompt caret", () => {
  assert.deepEqual(promptFileReferenceAt("Review @src/ser", 15), {
    start: 7,
    end: 15,
    path: "src/ser",
  });
  assert.deepEqual(promptFileReferenceAt("@README.md then continue", 10), {
    start: 0,
    end: 10,
    path: "README.md",
  });
  assert.equal(promptFileReferenceAt("email@example.com", 17), null);
  assert.equal(promptFileReferenceAt("Review @src/file", 7), null);

  assert.deepEqual(
    replacePromptFileReference("Review @src/ser then continue", { start: 7, end: 15, path: "src/ser" }, "src/server.ts"),
    { value: "Review @src/server.ts then continue", caret: 21 },
  );
});
