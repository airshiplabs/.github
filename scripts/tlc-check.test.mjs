import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedJar, checksum, judge, version } from "./tlc-check.mjs";

const success = "Model checking completed. No error has been found.";

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "tlc-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the workflow caches the release pinned by the runner", () => {
  const workflow = readFileSync(new URL("../.github/workflows/reusable-tla.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes('tla_version: { type: string, default: "' + version + '" }'));
  assert.ok(workflow.includes("path: ~/.cache/tlc/" + version + "/tla2tools.jar"));
  assert.ok(workflow.includes("key: tlc-${{ inputs.tla_version }}-" + checksum));
});

test("reject a corrupt cache and never publish a mismatched download", async t => {
  const cache = temporary(t);
  writeFileSync(join(cache, "tla2tools.jar"), "corrupt");
  t.mock.method(globalThis, "fetch", async () => new Response("wrong release"));
  await assert.rejects(cachedJar(cache), /checksum/);
  assert.deepEqual(readdirSync(cache), []);
});

test("a positive model needs both exit zero and the TLC completion message", () => {
  assert.ok(judge("A.cfg", "", 0, success));
  assert.ok(!judge("A.cfg", "", 0, "Parsing file"));
  assert.ok(!judge("A.cfg", "", 12, success));
});

test("only safety and liveness violations count for .violates.cfg", () => {
  const name = "A.case.violates.cfg";
  for (const code of [12, 13]) assert.ok(judge(name, "", code, "violation"));
  for (const code of [0, 1, 11, 14, null]) assert.ok(!judge(name, "", code, "error"));
  assert.ok(!judge(name, "", 12, success));
});

test("a header requires a failing exit and literal match, in addition to any suffix", () => {
  const header = "\\* Example\r\n\\* expect: Invariant A.B violated\r\nSPECIFICATION Spec";
  const output = "Error: Invariant A.B violated.";
  assert.ok(judge("A.case.cfg", header, 1, output));
  assert.ok(!judge("A.case.cfg", header, 0, output));
  assert.ok(!judge("A.case.cfg", header, null, output));
  assert.ok(!judge("A.case.cfg", header, 12, "Invariant AxB violated"));
  assert.ok(!judge("A.violates.cfg", header, 1, output));
  assert.ok(!judge("A.violates.cfg", header, 12, "different error"));
  assert.ok(judge("A.violates.cfg", header, 12, output));
  assert.throws(() => judge("A.cfg", "\\* expect:  \nSPECIFICATION Spec", 1, "error"), /expect/);
});

function fixture(t) {
  const root = temporary(t);
  const specs = join(root, "specs", "nested");
  const temp = join(root, "tmp");
  mkdirSync(specs, { recursive: true });
  mkdirSync(temp);
  writeFileSync(join(root, "local.jar"), "fixture");
  writeFileSync(join(specs, "Example.tla"), "module");
  writeFileSync(join(specs, "Example.case.cfg"), "SPECIFICATION Spec");
  writeFileSync(join(root, "java"), [
    "#!/bin/sh",
    "set -eu",
    'test -f "$3"',
    'test -f Example.tla && test -f Example.case.cfg || exit 2',
    'test "${10}" = Example.case.cfg && test "${11}" = Example.tla || exit 3',
    "mkdir states",
    "touch trace",
    'echo "$RESULT"',
    'exit "$CODE"',
  ].join("\n"), { mode: 0o755 });
  function run(args = [], env = {}) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "tlc-check.mjs"), ...args], {
      cwd: root, encoding: "utf8",
      env: {
        PATH: root + ":/usr/bin:/bin", TMPDIR: temp, TLA2TOOLS_JAR: "local.jar",
        RESULT: success, CODE: "0", ...env,
      },
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(temp), []);
    return result;
  }
  return { specs, run };
}

test("the CLI isolates every config and cleans up on success and failure", t => {
  const { specs, run } = fixture(t);
  const before = readdirSync(specs);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Example\.case\.cfg/);
  const failed = run(["specs/nested"], { SPEC_PATHS: "missing", CODE: "2", RESULT: "parse error" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /parse error/);
  assert.deepEqual(readdirSync(specs), before);
});

test("honor configured paths, require configs in each and check a local checksum when supplied", t => {
  const { run } = fixture(t);
  assert.match(run([], { SPEC_PATHS: "specs\ntmp" }).stderr, /No TLC configs/);
  assert.match(run([], { TLA2TOOLS_SHA256: "0".repeat(64) }).stderr, /checksum/);
  assert.match(run([], { TLA_VERSION: "unknown" }).stderr, /Unsupported/);
});

test("scratch copies cannot write through symlinks", t => {
  const { run, specs } = fixture(t);
  symlinkSync("Example.tla", join(specs, "trace"));
  assert.match(run().stderr, /symlink/);
});
