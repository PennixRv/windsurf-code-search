import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { buildConsumerPackage } from "../scripts/release/build-package.mjs";

function unpack(tarball, destination) {
  execFileSync("tar", ["-xzf", tarball, "-C", destination], {
    stdio: ["ignore", "ignore", "pipe"],
  });
}

async function checkSearchLocations(runtimeRoot) {
  const { PathGuard, ResourceBudget } = await import(pathToFileURL(join(runtimeRoot, "scripts/lib/path-guard.mjs")));
  const { ToolExecutor } = await import(pathToFileURL(join(runtimeRoot, "scripts/lib/executor.mjs")));
  const root = mkdtempSync(join(tmpdir(), "fast-context-locations-"));
  const budgets = [];
  const executor = (guard = new PathGuard(root), options = {}) => {
    const budget = new ResourceBudget();
    budgets.push(budget);
    return new ToolExecutor(guard, { budget, ...options });
  };
  const rgOptions = {
    rgBinary: "/synthetic/rg",
    async runProcess(_binary, args) {
      const cap = Number(args[args.indexOf("--max-count") + 1]);
      const events = args.slice(args.indexOf("--") + 1).flatMap((file) => (
        readFileSync(file, "utf8").split("\n").flatMap((line, index) => {
          const offset = line.indexOf("needle");
          if (offset < 0) return [];
          const start = Buffer.byteLength(line.slice(0, offset));
          return [{
            type: "match",
            data: {
              path: { text: file }, lines: { text: `${line}\n` }, line_number: index + 1,
              submatches: [{ start, end: start + 6 }],
            },
          }];
        }).slice(0, cap)
      ));
      return { status: events.length ? 0 : 1, stdout: events.map((event) => JSON.stringify(event)).join("\n") };
    },
  };
  try {
    writeFileSync(join(root, "stale.mjs"), "const old = true;\n");
    const guard = new PathGuard(root);
    const stale = executor(guard);
    await stale.readfile("/codebase/stale.mjs", 1, 1);
    writeFileSync(join(root, "stale.mjs"), "// inserted\nconst old = true;\n");
    assert.equal(await guard.validateCandidateRange("/codebase/stale.mjs", 1, 1, stale.budget), null);
    assert.equal(await stale.recoverCandidateRange("/codebase/stale.mjs"), null);
    assert.ok(stale.budget.snapshot().reasons.includes("candidate_changed"));
    const reread = await stale.readfile("/codebase/stale.mjs", 1, 2);
    assert.equal(reread.status, "truncated");
    assert.equal(reread.read_range, undefined);
    const fresh = executor(guard);
    assert.match((await fresh.readfile("/codebase/stale.mjs", 2, 2)).output, /^2:const old/);
    assert.ok(await guard.validateCandidateRange("/codebase/stale.mjs", 2, 2, fresh.budget));

    for (const count of [50, 51]) {
      writeFileSync(join(root, "cap.mjs"), "needle\n".repeat(count));
      const capped = executor(new PathGuard(root), rgOptions);
      const result = await capped.rg("needle", "/codebase/cap.mjs");
      assert.equal(result.status, count === 50 ? "complete" : "truncated");
      assert.equal(result.visited.matches, 50);
      assert.equal(result.output.split("\n").length, 50);
      if (count === 51) {
        assert.equal(result.reason, "file_match_limit");
        assert.deepEqual(result.continuation, { next_path: "/codebase/cap.mjs", next_line: 51 });
        assert.deepEqual(capped.budget.snapshot().reasons, ["file_match_limit"]);
        assert.match((await capped.readfile(result.continuation.next_path, result.continuation.next_line, 51)).output, /^51:needle$/);
      } else {
        assert.equal(result.continuation, null);
      }
    }

    mkdirSync(join(root, "many"));
    for (let index = 0; index < 5; index += 1) {
      writeFileSync(join(root, "many", `${index}.mjs`), "needle\n".repeat(41));
    }
    const global = executor(new PathGuard(root), rgOptions);
    const limited = await global.rg("needle", "/codebase/many");
    assert.equal(limited.status, "truncated");
    assert.equal(limited.reason, "match_limit");
    assert.equal(limited.visited.matches, 200);
    assert.deepEqual(global.budget.snapshot().reasons, ["match_limit"]);
    assert.equal(limited.continuation.next_line, 37);

    writeFileSync(join(root, "unicode.mjs"), [
      `${"a".repeat(239)}😀needle`,
      `${"😀".repeat(180)}${"a".repeat(300)}needle tail`,
      `${"😀".repeat(180)}a needle`,
      `${"a".repeat(238)}😀needle`,
    ].join("\n"));
    const unicode = executor(new PathGuard(root), rgOptions);
    const read = await unicode.readfile("/codebase/unicode.mjs", 1, 1);
    assert.equal(read.output, `1:${"a".repeat(239)}…`);
    assert.equal((await unicode.readfile("/codebase/unicode.mjs", 4, 4)).output, `4:${"a".repeat(238)}😀…`);
    const hits = await unicode.rg("needle", "/codebase/unicode.mjs");
    assert.equal(hits.status, "complete");
    assert.equal(hits.output.split("\n").length, 4);
    for (const row of hits.output.split("\n")) assert.match(row, /needle/);
    assert.match(hits.output, /:2:….*needle tail\n/);
    assert.equal(read.output.isWellFormed(), true);
    assert.equal(hits.output.isWellFormed(), true);
  } finally {
    for (const budget of budgets) budget.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

test("staged npm tarball contains exactly the individual allowlist", async (t) => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "fast-context-package-content-"));
  const packageJson = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  const expected = [...new Set(["package.json", ...packageJson.files])].sort();
  try {
    const artifact = buildConsumerPackage({ outputDirectory: temporaryDirectory });
    assert.deepEqual(artifact.files, expected);
    assert.equal(artifact.manifest.version, packageJson.version);
    assert.equal(artifact.manifest.scripts, undefined);
    assert.equal(artifact.manifest.devDependencies, undefined);
    assert.equal(typeof packageJson.scripts.test, "string");
    assert.equal(typeof packageJson.scripts["release:publish"], "string");
    assert.ok(artifact.files.every((path) => !path.startsWith("test/") && !path.startsWith("scripts/release/")));
    assert.ok(artifact.files.every((path) => !path.startsWith(".trellis/") && !path.startsWith(".codex/") && !path.startsWith(".github/")));

    const unpackDirectory = join(temporaryDirectory, "unpacked");
    mkdirSync(unpackDirectory);
    unpack(artifact.tarballPath, unpackDirectory);
    const installedRoot = join(unpackDirectory, "package");
    const installedManifest = JSON.parse(readFileSync(join(installedRoot, "package.json"), "utf8"));
    assert.equal(installedManifest.scripts, undefined);
    assert.equal(installedManifest.devDependencies, undefined);
    assert.ok(readFileSync(join(installedRoot, "README.md"), "utf8").includes("references/source-provenance.json"));
    const projection = JSON.parse(readFileSync(join(installedRoot, "references", "source-provenance.json"), "utf8"));
    assert.equal(projection.package, `@pennixrv/windsurf-code-search@${packageJson.version}`);
    assert.equal(projection.privacy.contains_credentials, false);
    assert.equal(projection.privacy.contains_runtime_state, false);
    assert.equal(projection.privacy.contains_local_absolute_paths, false);
    const serializedProjection = JSON.stringify(projection);
    assert.doesNotMatch(serializedProjection, /\/home\/|\\\\|\.trellis\/\.runtime|npm_[A-Za-z0-9_-]+|WINDSURF_API_KEY=/);
    await t.test("source runtime rejects stale locations and reports complete match windows and limits", () => (
      checkSearchLocations(resolve("."))
    ));
    await t.test("packed consumer preserves the same location, cap and Unicode behavior", () => (
      checkSearchLocations(installedRoot)
    ));
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

export { unpack };
