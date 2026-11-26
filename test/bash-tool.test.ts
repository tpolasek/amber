import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BashExecutor, BASH_TOOL, bashSpillDirectory, MAX_OUTPUT_CHARACTERS, parseBashInput } from "../src/bash-tool.js";

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

test("defines the Bash tool and parses its input with the default timeout", () => {
  assert.equal(BASH_TOOL.name, "Bash");
  assert.match(BASH_TOOL.description, /preserve stdout and stderr in the order Amber receives them/);
  assert.match(BASH_TOOL.description, /Foreground calls wait for completion and return the command output directly/);
  assert.match(BASH_TOOL.description, /background Bash call returns a b-prefixed task ID/);
  const runInBackground = (BASH_TOOL.input_schema.properties as Record<string, { description?: string }>).run_in_background;
  assert.match(
    runInBackground?.description ?? "",
    /retrieve the command output, task status, and exit-code metadata/,
  );
  assert.deepEqual(parseBashInput({ command: "  pwd  " }), {
    command: "pwd", timeoutMs: 120_000, runInBackground: false,
  });
  assert.deepEqual(parseBashInput({
    command: "npm test", timeout: 600, description: "Run tests", run_in_background: true,
  }), {
    command: "npm test", timeoutMs: 600_000, description: "Run tests", runInBackground: true,
  });
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: 0 }), {
    command: "pwd", timeoutMs: 30_000, runInBackground: false,
  });
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: "90" }), {
    command: "pwd", timeoutMs: 120_000, runInBackground: false,
  });
  assert.throws(() => parseBashInput({ command: "" }), /non-empty command/);
});

test("rounds Bash timeout up to the nearest allowed value, capped at the largest", () => {
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: 90 }), {
    command: "pwd", timeoutMs: 120_000, runInBackground: false,
  });
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: 291 }), {
    command: "pwd", timeoutMs: 290_000, runInBackground: false,
  });
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: 600 }), {
    command: "pwd", timeoutMs: 290_000, runInBackground: false,
  });
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: 290 }), {
    command: "pwd", timeoutMs: 290_000, runInBackground: false,
  });
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: 30, run_in_background: true }), {
    command: "pwd", timeoutMs: 60_000, runInBackground: true,
  });
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: 2_000, run_in_background: true }), {
    command: "pwd", timeoutMs: 1_200_000, runInBackground: true,
  });
  assert.deepEqual(parseBashInput({ command: "pwd", timeout: 1_200, run_in_background: true }), {
    command: "pwd", timeoutMs: 1_200_000, runInBackground: true,
  });
});

test("preserves stdout and stderr arrival order", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const output = await new BashExecutor().run(
    {
      command: "printf 'out-1\\n'; sleep 0.05; printf 'err-1\\n' >&2; sleep 0.05; printf 'out-2\\n'",
      timeoutMs: 2_000,
    },
    directory,
    new AbortController().signal,
    { onRunning: () => undefined, onOutput: () => undefined },
  );
  assert.equal(output.output, "out-1\nerr-1\nout-2\n");
  assert.equal(output.resultText, "out-1\nerr-1\nout-2");
});

test("runs Bash in the working directory and captures output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const canonicalDirectory = await realpath(directory);
  const executor = new BashExecutor();
  let runningDirectory = "";
  let runningStatus = {};
  let streamed = "";
  const result = await executor.run(
    { command: "printf amber", timeoutMs: 2_000 },
    directory,
    new AbortController().signal,
    {
      onRunning: (cwd, status) => { runningDirectory = cwd; runningStatus = status; },
      onOutput: (chunk) => { streamed += chunk; },
    },
  );
  assert.equal(runningDirectory, canonicalDirectory);
  assert.deepEqual(runningStatus, { text: "RUNNING", appendElapsed: true });
  assert.equal(streamed, "amber");
  assert.equal(result.output, "amber");
  assert.equal(result.status, "complete");
  assert.equal(result.exitCode, 0);
  assert.equal(result.workingDirectory, canonicalDirectory);
  assert.equal(result.resultText, "amber");
  assert.match(result.statusDisplay.text, /^(?:\d+ms|\d+(?:\.\d)?s)$/);
});

test("formats failing Bash results like Claude Code", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const executor = new BashExecutor();
  const hooks = { onRunning: () => undefined, onOutput: () => undefined };

  const bare = await executor.run(
    { command: "exit 7", timeoutMs: 2_000 }, directory, new AbortController().signal, hooks,
  );
  assert.equal(bare.status, "error");
  assert.equal(bare.resultText, "Exit code 7");

  const withStderr = await executor.run(
    { command: "printf oops 1>&2; exit 9", timeoutMs: 2_000 }, directory, new AbortController().signal, hooks,
  );
  assert.equal(withStderr.resultText, "Exit code 9\noops");

  const mixed = await executor.run(
    { command: "printf out; printf err 1>&2; exit 3", timeoutMs: 2_000 }, directory, new AbortController().signal, hooks,
  );
  assert.match(mixed.resultText, /^Exit code 3\n(outerr|errout)$/);
});

test("does not leak Node watch dependency reporting into Bash descendants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const interpreterPath = join(directory, "node path's");
  await symlink(process.execPath, interpreterPath);
  const previous = process.env.WATCH_REPORT_DEPENDENCIES;
  process.env.WATCH_REPORT_DEPENDENCIES = "1";
  try {
    const result = await new BashExecutor().run(
      // The login shell bash -lc starts may not have node on its PATH, so spawn an exact interpreter path.
      {
        command: `${quoteShellArgument(interpreterPath)} -e 'process.stdout.write(process.env.WATCH_REPORT_DEPENDENCIES ?? "unset")'`,
        timeoutMs: 2_000,
      },
      directory,
      new AbortController().signal,
      { onRunning: () => undefined, onOutput: () => undefined },
    );
    assert.equal(result.status, "complete");
    assert.equal(result.output, "unset");
  } finally {
    if (previous === undefined) delete process.env.WATCH_REPORT_DEPENDENCIES;
    else process.env.WATCH_REPORT_DEPENDENCIES = previous;
  }
});

test("times Bash out and serializes concurrent calls within one executor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const executor = new BashExecutor();
  const starts: string[] = [];
  const first = executor.run(
    { command: "sleep 0.15", timeoutMs: 2_000 }, directory, new AbortController().signal,
    { onRunning: () => starts.push("first"), onOutput: () => undefined },
  );
  const second = executor.run(
    { command: "printf second", timeoutMs: 2_000 }, directory, new AbortController().signal,
    { onRunning: () => starts.push("second"), onOutput: () => undefined },
  );
  await Promise.all([first, second]);
  assert.deepEqual(starts, ["first", "second"]);

  const timedOut = await executor.run(
    { command: "sleep 2", timeoutMs: 100 }, directory, new AbortController().signal,
    { onRunning: () => undefined, onOutput: () => undefined },
  );
  assert.equal(timedOut.status, "timed_out");
  assert.deepEqual(timedOut.statusDisplay, { text: "TIMED OUT 100ms" });
  assert.match(timedOut.resultText, /Timed out after 100 ms/);
});

test("separate session executors run concurrently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const firstExecutor = new BashExecutor();
  const secondExecutor = new BashExecutor();
  let firstCompleted = false;
  let secondStartedBeforeFirstCompleted = false;
  const first = firstExecutor.run(
    { command: "sleep 0.2", timeoutMs: 2_000 }, directory, new AbortController().signal,
    { onRunning: () => undefined, onOutput: () => undefined },
  ).then((result) => {
    firstCompleted = true;
    return result;
  });
  const second = secondExecutor.run(
    { command: "printf parallel", timeoutMs: 2_000 }, directory, new AbortController().signal,
    {
      onRunning: () => { secondStartedBeforeFirstCompleted = !firstCompleted; },
      onOutput: () => undefined,
    },
  );
  await Promise.all([first, second]);
  assert.equal(secondStartedBeforeFirstCompleted, true);
});

test("aborting a foreground Bash call stops its process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const executor = new BashExecutor();
  const controller = new AbortController();
  const started = Date.now();
  const result = executor.run(
    { command: "sleep 10", timeoutMs: 20_000 }, directory, controller.signal,
    { onRunning: () => controller.abort(), onOutput: () => undefined },
  );

  await assert.rejects(result, (error: unknown) => error instanceof Error && error.name === "AbortError");
  assert.ok(Date.now() - started < 2_000);
});

test("foreground Bash waits for its running status to persist before spawning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const marker = join(directory, "foreground-started");
  const executor = new BashExecutor();
  let releaseStatusSave: () => void = () => undefined;
  const statusSaved = new Promise<void>((resolve) => { releaseStatusSave = resolve; });
  let runningHookStarted: () => void = () => undefined;
  const runningHook = new Promise<void>((resolve) => { runningHookStarted = resolve; });

  const result = executor.run(
    { command: "printf started > foreground-started", timeoutMs: 2_000 },
    directory,
    new AbortController().signal,
    {
      onRunning: async () => {
        runningHookStarted();
        await statusSaved;
      },
      onOutput: () => undefined,
    },
  );

  await runningHook;
  await new Promise((resolve) => setTimeout(resolve, 50));
  await assert.rejects(stat(marker), { code: "ENOENT" });
  releaseStatusSave();
  await result;
  assert.equal(await readFile(marker, "utf8"), "started");
});

test("accepts a working directory outside the session roots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const executor = new BashExecutor();
  const result = await executor.run(
    { command: "pwd", workingDirectory: tmpdir(), timeoutMs: 2_000 },
    directory,
    new AbortController().signal,
    { onRunning: () => undefined, onOutput: () => undefined },
  );
  assert.equal(result.status, "complete");
  assert.equal(result.workingDirectory, await realpath(tmpdir()));
  assert.equal(result.output.trim(), await realpath(tmpdir()));
});

test("spills truncated foreground output to a temp file and reports its path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const command = `seq 1 ${MAX_OUTPUT_CHARACTERS + 1_000}`;
  const result = await new BashExecutor().run(
    { command, timeoutMs: 5_000 },
    directory,
    new AbortController().signal,
    { onRunning: () => undefined, onOutput: () => undefined },
  );
  const marker = "[output truncated]";
  // Visible output is bounded by the cap plus the truncation marker.
  assert.ok(result.output.length <= MAX_OUTPUT_CHARACTERS + marker.length + 2, "visible output must stay under the cap plus marker");
  assert.ok(result.output.includes(marker));
  assert.ok(result.spillPath, "spilled output must report a path");
  assert.equal(result.spillPath?.startsWith(bashSpillDirectory()), true);
  const spilled = await readFile(result.spillPath!, "utf8");
  assert.ok(spilled.length > 0, "spill file must contain the overflow");
  await rm(result.spillPath!, { force: true });
});

test("streams overflow to the spill file while surfacing the truncation marker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-bash-"));
  const result = await new BashExecutor().run(
    { command: `seq 1 ${MAX_OUTPUT_CHARACTERS + 100}`, timeoutMs: 5_000 },
    directory,
    new AbortController().signal,
    { onRunning: () => undefined, onOutput: () => undefined },
  );
  assert.match(result.resultText, /\[output truncated: full output spilled to \S+\]/);
  const spilled = await readFile(result.spillPath!, "utf8");
  assert.ok(spilled.length >= 100);
  await rm(result.spillPath!, { force: true });
});
