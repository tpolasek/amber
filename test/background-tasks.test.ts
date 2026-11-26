import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundTaskManager } from "../src/background-tasks.js";
import { MAX_OUTPUT_CHARACTERS } from "../src/bash-tool.js";
import {
  executeTaskOutput,
  executeTaskStop,
  parseTaskOutputInput,
  parseTaskStopInput,
  TASK_OUTPUT_TOOL,
  TASK_STOP_TOOL,
  type BackgroundAgentSource,
  type BackgroundAgentTask,
} from "../src/task-tools.js";

const NO_AGENTS: BackgroundAgentSource = {
  async task() {
    return null;
  },
};

function agentSource(sessionId: string, task: BackgroundAgentTask): BackgroundAgentSource {
  return {
    async task(requestedSessionId, taskId) {
      return requestedSessionId === sessionId && taskId === task.id ? { ...task } : null;
    },
  };
}

function runningAgent(overrides: Partial<BackgroundAgentTask> = {}): BackgroundAgentTask {
  return {
    id: "girl.desert.grand.6bbl8fx5",
    agentType: "general-purpose",
    description: "Research background agents",
    status: "running",
    result: "",
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

test("background Bash returns immediately and TaskOutput preserves stdout and stderr arrival order", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager();
  const task = await manager.start("session-one", {
    command: "printf 'out-1\\n'; sleep 0.05; printf 'err-1\\n' >&2; sleep 0.05; printf 'out-2\\n'",
    description: "Emit task output",
    timeoutMs: 2_000,
    runInBackground: true,
  }, directory);

  assert.match(task.id, /^b[0-9a-z]{8}$/);
  assert.equal(task.status, "running");
  assert.equal(task.description, "Emit task output");

  const pending = await manager.output("session-one", task.id, false, 0);
  assert.equal(pending.retrievalStatus, "not_ready");
  assert.equal(pending.task.status, "running");

  const result = await executeTaskOutput(manager, NO_AGENTS, "session-one", {
    taskId: task.id, block: true, timeoutMs: 2_000,
  });
  assert.match(result.output, /status: completed/);
  assert.match(result.output, /output:\nout-1\nerr-1\nout-2/);
  assert.doesNotMatch(result.output, /stdout:|stderr:/);
  assert.match(result.resultText, /<retrieval_status>success<\/retrieval_status>/);
  assert.match(result.resultText, /<task_type>local_bash<\/task_type>/);
  assert.match(result.resultText, /<exit_code>0<\/exit_code>/);
  assert.match(result.resultText, /<output>\nout-1\nerr-1\nout-2\n<\/output>/);
  const completed = manager.get("session-one", task.id);
  assert.equal(completed?.stdout, "out-1\nout-2\n");
  assert.equal(completed?.stderr, "err-1\n");
  assert.equal(completed?.combinedOutput, "out-1\nerr-1\nout-2\n");
});

test("finished tasks are retained up to a bound, oldest first", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager(2);
  const started: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const task = await manager.start("session-one", {
      command: "true", description: `task ${index}`, timeoutMs: 2_000, runInBackground: true,
    }, directory);
    // Finishing in start order keeps the eviction order deterministic.
    await manager.output("session-one", task.id, true, 2_000);
    started.push(task.id);
  }
  assert.equal(manager.get("session-one", started[0]!), null);
  assert.equal(manager.get("session-one", started[1]!)?.status, "completed");
  assert.equal(manager.get("session-one", started[2]!)?.status, "completed");
});

test("TaskOutput times out without stopping a task", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager();
  const task = await manager.start("session-one", {
    command: "sleep 0.2; printf done", timeoutMs: 2_000, runInBackground: true,
  }, directory);
  const result = await manager.output("session-one", task.id, true, 10);
  assert.equal(result.retrievalStatus, "timeout");
  assert.equal(result.task.status, "running");
  const completed = await manager.output("session-one", task.id, true, 2_000);
  assert.equal(completed.task.status, "completed");
});

test("aborting a TaskOutput wait leaves the background command running", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager();
  const task = await manager.start("session-one", {
    command: "sleep 0.15; printf survived", timeoutMs: 2_000, runInBackground: true,
  }, directory);
  const controller = new AbortController();
  const waiting = manager.output("session-one", task.id, true, 2_000, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(manager.get("session-one", task.id)?.status, "running");
  const completed = await manager.output("session-one", task.id, true, 2_000);
  assert.equal(completed.task.status, "completed");
  assert.equal(completed.task.stdout, "survived");
});

test("background Bash applies its timeout without blocking TaskOutput", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager();
  const task = await manager.start("session-one", {
    command: "sleep 5", timeoutMs: 100, runInBackground: true,
  }, directory);
  const completed = await manager.output("session-one", task.id, true, 2_000);
  assert.equal(completed.retrievalStatus, "success");
  assert.equal(completed.task.status, "timed_out");
});

test("an aborted session cannot start a background Bash process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    manager.start("session-one", {
      command: "sleep 5", timeoutMs: 10_000, runInBackground: true,
    }, directory, controller.signal),
    { name: "AbortError" },
  );
  assert.deepEqual(manager.list("session-one"), []);
});

test("TaskStop kills a task and task IDs cannot cross sessions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager();
  const task = await manager.start("session-one", {
    command: "sleep 5", timeoutMs: 10_000, runInBackground: true,
  }, directory);

  assert.equal(manager.get("session-two", task.id), null);
  await assert.rejects(
    manager.output("session-two", task.id, false, 0),
    { message: `No task found with ID: ${task.id}` },
  );
  const stopped = executeTaskStop(manager, "session-one", task.id);
  assert.match(stopped.resultText, /Successfully stopped task/);
  assert.equal(manager.get("session-one", task.id)?.status, "killed");
  await assert.rejects(async () => executeTaskStop(manager, "session-one", task.id), /not running/);
});

test("task listing includes only active tasks for the session, newest first", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager();
  const first = await manager.start("session-one", {
    command: "sleep 5", description: "First task", timeoutMs: 10_000, runInBackground: true,
  }, directory);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await manager.start("session-one", {
    command: "sleep 5", description: "Second task", timeoutMs: 10_000, runInBackground: true,
  }, directory);
  const completed = await manager.start("session-one", {
    command: "printf done", timeoutMs: 2_000, runInBackground: true,
  }, directory);
  await manager.output("session-one", completed.id, true, 2_000);
  const otherSession = await manager.start("session-two", {
    command: "sleep 5", timeoutMs: 10_000, runInBackground: true,
  }, directory);

  assert.deepEqual(manager.list("session-one").map((task) => task.id), [second.id, first.id]);
  assert.equal(manager.list("session-one").some((task) => task.id === completed.id), false);
  assert.equal(manager.list("session-one").some((task) => task.id === otherSession.id), false);
  assert.deepEqual(
    manager.stopSession("session-one").map((task) => task.id).sort(),
    [first.id, second.id].sort(),
  );
  assert.equal(manager.get("session-one", first.id)?.status, "killed");
  assert.equal(manager.get("session-one", second.id)?.status, "killed");
  assert.equal(manager.get("session-two", otherSession.id)?.status, "running");
  manager.stopAll();
});

test("task tool parsers use Claude Code argument conventions", () => {
  assert.match(TASK_OUTPUT_TOOL.description, /retrieval status, task status, and exit-code metadata/);
  assert.match(TASK_OUTPUT_TOOL.description, /foreground Bash.*direct Bash result/);
  assert.match(TASK_OUTPUT_TOOL.description, /b-prefixed IDs.*linked session IDs/);
  assert.match(TASK_OUTPUT_TOOL.description, /Numeric-string planning task IDs.*not accepted/);
  assert.match(TASK_STOP_TOOL.description, /accepts only b-prefixed IDs/);
  assert.match(TASK_STOP_TOOL.description, /TaskStop cannot stop agents/);
  assert.deepEqual(parseTaskOutputInput({ task_id: "b123", block: false, timeout: 60 }), {
    taskId: "b123", block: false, timeoutMs: 60_000,
  });
  assert.deepEqual(parseTaskOutputInput({ task_id: "b123" }), {
    taskId: "b123", block: true, timeoutMs: 30_000,
  });
  assert.equal(parseTaskStopInput({ task_id: "b123" }), "b123");
  assert.equal(parseTaskStopInput({ shell_id: "legacy" }), "legacy");
  assert.throws(() => parseTaskOutputInput({ task_id: "b123", timeout: -1 }), /timeout/);
  assert.throws(() => parseTaskOutputInput({ task_id: "b123", timeout: 291 }), /one of 5, 30, 60, 120, 240, 290 seconds/);
  assert.throws(() => parseTaskStopInput({}), /task_id/);
});

test("TaskOutput resolves a completed background agent", async () => {
  const manager = new BackgroundTaskManager();
  const agent = runningAgent({
    status: "complete",
    result: "Background agents live in sub-sessions.\n",
    completedAt: new Date().toISOString(),
  });
  const result = await executeTaskOutput(manager, agentSource("session-one", agent), "session-one", {
    taskId: agent.id, block: true, timeoutMs: 0,
  });
  assert.match(result.output, /status: completed/);
  assert.match(result.output, /agent: general-purpose/);
  assert.match(result.output, /result:\nBackground agents live in sub-sessions\./);
  assert.match(result.resultText, /<retrieval_status>success<\/retrieval_status>/);
  assert.match(result.resultText, /<task_id>girl\.desert\.grand\.6bbl8fx5<\/task_id>/);
  assert.match(result.resultText, /<task_type>agent<\/task_type>/);
  assert.match(result.resultText, /<agent_type>general-purpose<\/agent_type>/);
  assert.match(result.resultText, /<status>completed<\/status>/);
  assert.match(result.resultText, /<summary>Research background agents<\/summary>/);
  assert.match(result.resultText, /<output>\nBackground agents live in sub-sessions\.\n<\/output>/);
});

test("TaskOutput resolves a failed background agent", async () => {
  const manager = new BackgroundTaskManager();
  const agent = runningAgent({ status: "error", result: "Agent failed without a final response." });
  const result = await executeTaskOutput(manager, agentSource("session-one", agent), "session-one", {
    taskId: agent.id, block: true, timeoutMs: 0,
  });
  assert.match(result.output, /status: failed/);
  assert.match(result.resultText, /<status>failed<\/status>/);
  assert.match(result.resultText, /<output>\nAgent failed without a final response\.\n<\/output>/);
});

test("TaskOutput resolves a stopped background agent", async () => {
  const manager = new BackgroundTaskManager();
  const agent = runningAgent({ status: "stopped", result: "Agent stopped by the user." });
  const result = await executeTaskOutput(manager, agentSource("session-one", agent), "session-one", {
    taskId: agent.id, block: true, timeoutMs: 0,
  });
  assert.match(result.output, /status: stopped/);
  assert.match(result.resultText, /<status>stopped<\/status>/);
  assert.match(result.resultText, /<output>\nAgent stopped by the user\.\n<\/output>/);
});

test("TaskOutput waits for a running background agent to finish", async () => {
  const manager = new BackgroundTaskManager();
  const agent = runningAgent();
  const source: BackgroundAgentSource = {
    async task(sessionId, taskId) {
      if (sessionId !== "session-one" || taskId !== agent.id) return null;
      if (agent.status === "running" && Date.now() - Date.parse(agent.startedAt) >= 50) {
        agent.status = "complete";
        agent.result = "Finished after waiting.";
      }
      return { ...agent };
    },
  };
  const result = await executeTaskOutput(manager, source, "session-one", {
    taskId: agent.id, block: true, timeoutMs: 2_000,
  });
  assert.match(result.resultText, /<retrieval_status>success<\/retrieval_status>/);
  assert.match(result.resultText, /<status>completed<\/status>/);
  assert.match(result.resultText, /<output>\nFinished after waiting\.\n<\/output>/);
});

test("TaskOutput reports a running background agent without blocking", async () => {
  const manager = new BackgroundTaskManager();
  const agent = runningAgent({ result: "Still searching…" });
  const result = await executeTaskOutput(manager, agentSource("session-one", agent), "session-one", {
    taskId: agent.id, block: false, timeoutMs: 5_000,
  });
  assert.match(result.resultText, /<retrieval_status>not_ready<\/retrieval_status>/);
  assert.match(result.resultText, /<status>running<\/status>/);
  assert.equal(agent.status, "running");
});

test("TaskOutput times out while a background agent keeps running", async () => {
  const manager = new BackgroundTaskManager();
  const agent = runningAgent();
  const result = await executeTaskOutput(manager, agentSource("session-one", agent), "session-one", {
    taskId: agent.id, block: true, timeoutMs: 260,
  });
  assert.match(result.resultText, /<retrieval_status>timeout<\/retrieval_status>/);
  assert.match(result.resultText, /<status>running<\/status>/);
  assert.equal(agent.status, "running");
});

test("aborting a TaskOutput wait leaves a background agent running", async () => {
  const manager = new BackgroundTaskManager();
  const agent = runningAgent();
  const controller = new AbortController();
  const waiting = executeTaskOutput(manager, agentSource("session-one", agent), "session-one", {
    taskId: agent.id, block: true, timeoutMs: 5_000,
  }, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(agent.status, "running");
});

test("background agent IDs cannot cross sessions and unknown IDs fail", async () => {
  const manager = new BackgroundTaskManager();
  const agent = runningAgent();
  const source = agentSource("session-one", agent);
  await assert.rejects(
    executeTaskOutput(manager, source, "session-two", { taskId: agent.id, block: false, timeoutMs: 0 }),
    { message: "No task found with ID: girl.desert.grand.6bbl8fx5" },
  );
  await assert.rejects(
    executeTaskOutput(manager, NO_AGENTS, "session-one", { taskId: "b00000000", block: false, timeoutMs: 0 }),
    { message: "No task found with ID: b00000000" },
  );
  assert.throws(
    () => executeTaskStop(manager, "session-one", agent.id),
    { message: "No task found with ID: girl.desert.grand.6bbl8fx5" },
  );
});

test("spills truncated background output and exposes the spill path via TaskOutput", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-task-"));
  const manager = new BackgroundTaskManager();
  const task = await manager.start("session-one", {
    command: `seq 1 ${MAX_OUTPUT_CHARACTERS + 500}`,
    timeoutMs: 5_000,
    runInBackground: true,
  }, directory);
  const result = await executeTaskOutput(manager, NO_AGENTS, "session-one", {
    taskId: task.id, block: true, timeoutMs: 5_000,
  });
  assert.match(result.output, /spill file: /);
  assert.match(result.resultText, /<spill_file>.*<\/spill_file>/);
  const completed = manager.get("session-one", task.id);
  assert.ok(completed?.spillPath, "completed task reports a spill path");
  assert.ok(completed?.combinedOutput.includes("[output truncated]"));
  const spilled = await readFile(completed!.spillPath!, "utf8");
  assert.ok(spilled.length > 0);
  await rm(completed!.spillPath!, { force: true });
});
