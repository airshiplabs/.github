import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, prBase } from "./file-token-limit.mjs";

function fixture(t) {
  const root = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "token-limit-"));
  process.chdir(dir);
  t.after(() => {
    process.chdir(root);
    rmSync(dir, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync("scripts");
  const snapshot = files => {
    for (const [name, content] of Object.entries(files)) writeFileSync(name, content);
    git("add", "-A");
    return git("write-tree");
  };
  return { git, snapshot, empty: snapshot({}) };
}

test("use the merge's first parent even when the event base is stale", () => {
  assert.equal(prBase(["current", "topic"], "stale", "topic"), "current");
});

test("a developer merge uses the merge base, including when no PR head is given", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const parents = ["prior-feature", "upstream"];
  assert.equal(prBase(parents, head, head), head);
  assert.equal(prBase(parents, head), head);
});

test("an unavailable push base checks the entire current tree", () => {
  const cli = fileURLToPath(new URL("./file-token-limit.mjs", import.meta.url));
  const options = { encoding: "utf8", env: { ...process.env, TOKEN_LIMIT: "10" } };
  const all = spawnSync(process.execPath, [cli, "--all"], options);
  const push = spawnSync(process.execPath, [cli, "--push", "1".repeat(40)], options);
  assert.match(all.stderr, /"README.md" has/);
  assert.equal(push.status, 1);
  assert.equal(push.stderr, all.stderr);
});

test("changed oversized text must shrink, including same-size rewrites and renames", t => {
  const { snapshot } = fixture(t);
  const old = "a".repeat(20002);
  const base = snapshot({ smaller: old, larger: old, equal: old, prior: old, crossing: "a" });
  rmSync("prior");
  const tree = snapshot({
    smaller: old.slice(1), larger: old + "a", equal: old.replace("a", "b"),
    renamed: old, limit: "é".repeat(10000), crossing: old, "new\nfile": old,
  });
  const errors = check(base, tree, 20000);
  assert.deepEqual(errors.map(e => e.split(" has ")[0]), [
    '"crossing"', '"equal"', '"larger"', '"new\\nfile"', '"renamed"',
  ]);
  assert.match(errors[1], /20001 or fewer/);
});

test("exclude generated files, binary data, symlinks and gitlinks", t => {
  const { git, empty, snapshot } = fixture(t);
  symlinkSync("nonexistent-long-target", "link");
  snapshot({ ".gitattributes": "generated linguist-generated\n", generated: "g".repeat(80),
    binary: Buffer.alloc(80) });
  git("update-index", "--add", "--cacheinfo", "160000," + "1".repeat(40) + ",module");
  assert.deepEqual(check(empty, git("write-tree"), 40), []);
});

for (const file of [".file-token-limit.ignore", "scripts/file-token-limit.ignore", "custom"]) {
  test("read patterns from the checked tree at " + file, t => {
    const { empty, snapshot } = fixture(t);
    mkdirSync("scripts/dist");
    const text = "a".repeat(100);
    const tree = snapshot({ [file]: "# generated\n*.lock\ndist/\nscripts/*.gen",
      "scripts/pkg.lock": text, "scripts/dist/code": text, "scripts/data.gen": text, keep: text });
    writeFileSync(file, "keep\n");
    const failures = check(empty, tree, 60, file === "custom" ? file : "");
    assert.equal(failures.length, 1);
    assert.match(failures[0], /"keep"/);
    assert.throws(() => check(empty, tree, 60, "missing"), /Missing ignore file/);
  });
}

test("local check uses the staged blob on an unborn branch", t => {
  const { snapshot } = fixture(t);
  snapshot({ staged: "a".repeat(20001) });
  writeFileSync("staged", "small");
  const cli = fileURLToPath(new URL("./file-token-limit.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /"staged" has 20001 bytes/);
});
