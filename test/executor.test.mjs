import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { PathGuard, ResourceBudget } from "../scripts/lib/path-guard.mjs";
import { runBoundedProcess, ToolExecutor } from "../scripts/lib/executor.mjs";

function matchEvent(path, text = "needle\n", lineNumber = 1) {
  return `${JSON.stringify({
    type: "match",
    data: {
      path: { text: path }, lines: { text }, line_number: lineNumber,
      submatches: [{ start: 0, end: Buffer.byteLength(text.trimEnd()) }],
    },
  })}\n`;
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

test("same-call file reads keep separate ranges and reject a change before reuse", async () => {
  const root = mkdtempSync(join(tmpdir(), "fast-context-read-batch-"));
  const local = join(root, "source.mjs");
  writeFileSync(local, "first\nsecond\n");
  try {
    const command = { type: "readfile", file: "/codebase/source.mjs", start_line: 1, end_line: 1 };
    const tool = new ToolExecutor(new PathGuard(root), {
      onCommandResult({ command_index }) {
        if (command_index === "command2") writeFileSync(local, "changed version\n");
      },
    });
    const output = await tool.execToolCall({
      command1: command,
      command2: { ...command, start_line: 2, end_line: 2 },
      command3: command,
    });
    assert.match(output, /1:first/);
    assert.match(output, /2:second/);
    assert.match(output, /candidate_changed/);
    assert.doesNotMatch(output, /changed version/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executor uses approved files, fixed rg JSON argv, and minimal environment", async () => {
  const root = mkdtempSync(join(tmpdir(), "fast-context-exec-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "ok.mjs"), "needle\n");
  writeFileSync(join(root, ".env"), "needle-secret\n");
  const budget = new ResourceBudget();
  try {
    const guard = new PathGuard(root);
    let call;
    const executor = new ToolExecutor(guard, {
      budget,
      rgBinary: "/opt/rg",
      async runProcess(binary, args, options) {
        call = { binary, args, options };
        const file = args.at(-1);
        return { status: 0, stdout: matchEvent(file) };
      },
    });
    const result = await executor.rg("-n --hidden SENTINEL", "/codebase");
    assert.equal(result.status, "complete");
    assert.match(result.output, /\/codebase\/src\/ok\.mjs:1:needle/);
    assert.equal(call.binary, "/opt/rg");
    assert.deepEqual(call.args.slice(0, 9), [
      "--no-config", "--no-ignore", "--no-follow", "--json", "--max-count",
      "51", "--regexp", "-n --hidden SENTINEL", "--",
    ]);
    assert.deepEqual(call.options.env, { LANG: "C", LC_ALL: "C", RIPGREP_CONFIG_PATH: "" });
    assert.ok(call.args.every((arg) => !arg.includes(".env")));
    assert.deepEqual(
      await executor.recoverCandidateRange("/codebase/src/ok.mjs", { start_line: 8, end_line: 10 }),
      {
        relativePath: "src/ok.mjs",
        startLine: 1,
        endLine: 1,
        lineCount: 1,
      },
    );
    assert.equal((await executor.tree("/codebase", 1)).output.includes(".env"), false);
    assert.equal((await executor.ls("/codebase", false, true)).output.includes(".env"), false);
    assert.match((await executor.glob("*.mjs", "/codebase/src", "file")).output, /ok\.mjs/);
  } finally {
    budget.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("candidate recovery does not reinterpret rg evidence after a version change", async () => {
  const budget = new ResourceBudget();
  let reads = 0;
  const guard = {
    normalizeVirtualPath() { return "src/changing.mjs"; },
    async validateCandidateRange() {
      budget.markTruncated("candidate_changed");
      return null;
    },
    async readText() {
      reads += 1;
      return { read_range: { start_line: 1, end_line: 1 } };
    },
  };
  try {
    const executor = new ToolExecutor(guard, { budget });
    executor.readEvidence.set("src/changing.mjs", [{ start_line: 1, end_line: 1 }]);
    executor.rgEvidence.set("src/changing.mjs", [1]);
    assert.equal(await executor.recoverCandidateRange("/codebase/src/changing.mjs"), null);
    assert.equal(reads, 0);
    assert.deepEqual(budget.snapshot().reasons, ["candidate_changed"]);
  } finally {
    budget.dispose();
  }
});

test("implementation evidence ranks guarded reads before the strongest rg path", () => {
  const budget = new ResourceBudget();
  try {
    const executor = new ToolExecutor({}, { budget });
    executor.readEvidence.set("src/primary.mjs", [{ start_line: 1, end_line: 10 }]);
    executor.readEvidence.set("test/primary.test.mjs", [{ start_line: 1, end_line: 10 }]);
    executor.rgEvidence.set("src/weak.mjs", [4]);
    executor.rgEvidence.set("src/strong.mjs", [2, 8, 12]);
    assert.deepEqual(executor.implementationEvidencePaths({ includeRg: false }), [
      "src/primary.mjs",
    ]);
    assert.deepEqual(executor.implementationEvidencePaths(), [
      "src/primary.mjs",
      "src/strong.mjs",
      "src/weak.mjs",
    ]);
  } finally {
    budget.dispose();
  }
});

test("test import recovery resolves one guarded TypeScript implementation", async () => {
  const root = mkdtempSync(join(tmpdir(), "fast-context-import-recovery-"));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "src", "implementation.ts"), "export const implementation = true;\n");
  writeFileSync(
    join(root, "test", "implementation.test.ts"),
    'import { implementation } from "../src/implementation.js";\n',
  );
  const budget = new ResourceBudget();
  try {
    const executor = new ToolExecutor(new PathGuard(root), { budget });
    assert.deepEqual(await executor.recoverImportedImplementation(["test/implementation.test.ts"]), {
      relativePath: "src/implementation.ts",
      startLine: 1,
      endLine: 1,
      lineCount: 1,
    });
  } finally {
    budget.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("executor exposes closed typed failures without child details", async () => {
  const root = mkdtempSync(join(tmpdir(), "fast-context-exec-"));
  writeFileSync(join(root, "ok.txt"), "x\n");
  const budget = new ResourceBudget();
  try {
    const executor = new ToolExecutor(new PathGuard(root), {
      budget,
      rgBinary: "/opt/rg",
      async runProcess() {
        throw new Error("child stderr SECRET_SENTINEL");
      },
    });
    await assert.rejects(executor.rg("x", "/codebase"), { code: "FC_TOOL_UNAVAILABLE" });
    const rendered = await executor.execToolCall({
      command1: { type: "rg", pattern: "x", path: "/codebase" },
    });
    assert.match(rendered, /"status":"failure"/);
    assert.match(rendered, /"code":"FC_TOOL_UNAVAILABLE"/);
    assert.doesNotMatch(rendered, /SECRET_SENTINEL|child stderr/);
  } finally {
    budget.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("rg rejects missing or invalid UTF-8 submatch offsets", async () => {
  const root = mkdtempSync(join(tmpdir(), "fast-context-rg-offsets-"));
  writeFileSync(join(root, "ok.mjs"), "needle\n");
  const budget = new ResourceBudget();
  try {
    for (const submatches of [undefined, [], [{ start: -1, end: 6 }], [{ start: 0, end: 100 }]]) {
      const executor = new ToolExecutor(new PathGuard(root), {
        budget,
        rgBinary: "/synthetic/rg",
        async runProcess(_binary, args) {
          const event = JSON.parse(matchEvent(args.at(-1)));
          event.data.submatches = submatches;
          return { status: 0, stdout: JSON.stringify(event) };
        },
      });
      await assert.rejects(executor.rg("needle", "/codebase/ok.mjs"), { code: "FC_TOOL_UNAVAILABLE" });
    }
  } finally {
    budget.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("rg searches batches beyond file 512 and preserves truncation when enumeration stops", async () => {
  const root = mkdtempSync(join(tmpdir(), "fast-context-rg-batches-"));
  for (let index = 0; index < 513; index += 1) {
    writeFileSync(join(root, `file-${String(index).padStart(3, "0")}.mjs`), "ordinary\n");
  }
  writeFileSync(join(root, "z-target.mjs"), "needle\n");
  const completeBudget = new ResourceBudget();
  const limitedBudget = new ResourceBudget({ limits: { MAX_WALK_FILES: 512 } });
  const cappedBudget = new ResourceBudget();
  try {
    let completeCalls = 0;
    const complete = new ToolExecutor(new PathGuard(root), {
      budget: completeBudget,
      rgBinary: "/opt/rg",
      async runProcess(_binary, args) {
        completeCalls += 1;
        const files = args.slice(args.indexOf("--") + 1);
        const target = files.find((file) => file.endsWith("z-target.mjs"));
        return target
          ? { status: 0, stdout: matchEvent(target) }
          : { status: 1, stdout: "" };
      },
    });
    const completeResult = await complete.rg("needle", "/codebase");
    assert.equal(completeResult.status, "complete");
    assert.equal(completeCalls, 5);
    assert.match(completeResult.output, /\/codebase\/z-target\.mjs:1:needle/);

    let limitedCalls = 0;
    const limited = new ToolExecutor(new PathGuard(root), {
      budget: limitedBudget,
      rgBinary: "/opt/rg",
      async runProcess() {
        limitedCalls += 1;
        return { status: 1, stdout: "" };
      },
    });
    const limitedResult = await limited.rg("needle", "/codebase");
    assert.equal(limitedResult.status, "truncated");
    assert.equal(limitedResult.reason, "file_limit");
    assert.equal(limitedResult.output, "(no matches in visited files)");
    assert.equal(limitedCalls, 4);
    assert.ok(limitedResult.continuation);

    writeFileSync(join(root, "file-000.mjs"), "needle\n".repeat(51));
    let cappedCalls = 0;
    const capped = new ToolExecutor(new PathGuard(root), {
      budget: cappedBudget,
      rgBinary: "/opt/rg",
      async runProcess(_binary, args) {
        cappedCalls += 1;
        const files = args.slice(args.indexOf("--") + 1);
        const first = files.find((file) => file.endsWith("file-000.mjs"));
        const target = files.find((file) => file.endsWith("z-target.mjs"));
        const stdout = (first ? Array.from({ length: 51 }, (_, index) => (
          matchEvent(first, "needle\n", index + 1)
        )).join("") : "") + (target ? matchEvent(target) : "");
        return { status: stdout ? 0 : 1, stdout };
      },
    });
    const cappedResult = await capped.rg("needle", "/codebase");
    assert.equal(cappedCalls, 5);
    assert.equal(cappedResult.status, "truncated");
    assert.equal(cappedResult.reason, "file_match_limit");
    assert.equal(cappedResult.visited.matches, 51);
    assert.match(cappedResult.output, /\/codebase\/z-target\.mjs:1:needle/);
    assert.deepEqual(cappedResult.continuation, { next_path: "/codebase/file-000.mjs", next_line: 51 });
  } finally {
    completeBudget.dispose();
    limitedBudget.dispose();
    cappedBudget.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("runBoundedProcess waits for an aborted child to close and leaves no process", async (t) => {
  const controller = new AbortController();
  let pid;
  t.after(() => {
    if (pid && processExists(pid)) process.kill(pid, "SIGKILL");
  });
  const started = performance.now();
  const pending = runBoundedProcess(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
    {
      signal: controller.signal,
      killGraceMs: 25,
      onSpawn(value) {
        pid = value;
        setTimeout(() => controller.abort(), 50);
      },
    },
  );
  await assert.rejects(pending, { code: "FC_TOOL_UNAVAILABLE" });
  assert.equal(processExists(pid), false);
  assert.ok(performance.now() - started < 1_000);
});

test("runBoundedProcess enforces output bytes before collecting an entire child response", async (t) => {
  let pid;
  t.after(() => {
    if (pid && processExists(pid)) process.kill(pid, "SIGKILL");
  });
  await assert.rejects(
    runBoundedProcess(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(4096)); setInterval(() => {}, 1000)"],
      { maxOutputBytes: 64, killGraceMs: 25, onSpawn: (value) => { pid = value; } },
    ),
    { code: "FC_OUTPUT_LIMIT" },
  );
  assert.equal(processExists(pid), false);
});
