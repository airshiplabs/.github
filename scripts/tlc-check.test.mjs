import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedJar, checksum, expectedError, judge, version } from "./tlc-check.mjs";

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
  const download = t.mock.method(globalThis, "fetch", async () => new Response("wrong release"));
  await assert.rejects(cachedJar(cache), /checksum/);
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(readdirSync(cache), []);
});

test("clear a directory at the jar path and fail immediately on HTTP 404", async t => {
  const cache = temporary(t);
  mkdirSync(join(cache, "tla2tools.jar", "invalid"), { recursive: true });
  const download = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  await assert.rejects(cachedJar(cache), /HTTP 404/);
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(readdirSync(cache), []);
});

test("retry transient download errors at most twice", async t => {
  const cache = temporary(t);
  const download = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  download.mock.mockImplementationOnce(async () => { throw new TypeError("network failure"); });
  download.mock.mockImplementationOnce(async () => new Response(null, { status: 429 }), 1);
  await assert.rejects(cachedJar(cache), /HTTP 503/);
  assert.equal(download.mock.callCount(), 3);
  assert.deepEqual(readdirSync(cache), []);
});

test("retry HTTP 503, verify the response and leave a cache symlink target untouched", async t => {
  const cache = temporary(t);
  const target = join(temporary(t), "other.jar");
  writeFileSync(target, "untouched");
  symlinkSync(target, join(cache, "tla2tools.jar"));
  const download = t.mock.method(globalThis, "fetch", async () => new Response("wrong release"));
  download.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
  await assert.rejects(cachedJar(cache), /checksum/);
  assert.equal(download.mock.callCount(), 2);
  assert.equal(readFileSync(target, "utf8"), "untouched");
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
  const header = expectedError("A.case.cfg", "\\* Example\r\n\\* expect: Invariant A.B violated\r\nSPECIFICATION Spec");
  const output = "Error: Invariant A.B violated.";
  assert.ok(judge("A.case.cfg", header, 1, output));
  assert.ok(!judge("A.case.cfg", header, 0, output));
  assert.ok(!judge("A.case.cfg", header, null, output));
  assert.ok(!judge("A.case.cfg", header, 12, "Invariant AxB violated"));
  assert.ok(!judge("A.violates.cfg", header, 1, output));
  assert.ok(!judge("A.violates.cfg", header, 12, "different error"));
  assert.ok(judge("A.violates.cfg", header, 12, output));
  assert.throws(() => expectedError("A.cfg", "\\* expect:  \nSPECIFICATION Spec"), /expect/);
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
    'test "$7" = -metadir',
    'mkdir "$8"',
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
  return { root, specs, run };
}

test("the CLI isolates every config and cleans up on success and failure", t => {
  const { specs, run } = fixture(t);
  writeFileSync(join(specs, "states"), "unrelated file");
  const before = readdirSync(specs);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Example\.case\.cfg/);
  const failed = run(["specs/nested"], { SPEC_PATHS: "missing", CODE: "2", RESULT: "parse error" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /parse error/);
  assert.deepEqual(readdirSync(specs), before);
  assert.equal(readFileSync(join(specs, "states"), "utf8"), "unrelated file");
});

test("reject duplicate expect headers before looking for Java", t => {
  const { specs, run } = fixture(t);
  writeFileSync(join(specs, "Example.case.cfg"), "\\* expect: first\n\\* expect: second\n");
  const result = run([], { PATH: "" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid expect header/);
});

test("allow a symlink to a trusted local jar and check its target when requested", t => {
  const { root, run } = fixture(t);
  symlinkSync("local.jar", join(root, "alias.jar"));
  const env = { TLA2TOOLS_JAR: "alias.jar" };
  const result = run([], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(run([], { ...env, TLA2TOOLS_SHA256: "0".repeat(64) }).stderr, /checksum/);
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
