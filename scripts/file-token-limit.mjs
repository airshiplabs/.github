import { execFileSync } from "node:child_process";
import { basename, matchesGlob } from "node:path";

function git(args, input) {
  return execFileSync("git", args, { input, maxBuffer: 128 * 1024 * 1024 });
}

function revision(...args) {
  return git(args).toString().trim();
}

function emptyTree() {
  return git(["hash-object", "-t", "tree", "--stdin"], "").toString().trim();
}

export function prBase(parents, base, prHead) {
  // A synthetic merge already contains changes from the current target branch.
  if (parents.length === 2 && parents[1] === prHead) return parents[0];
  return revision("merge-base", base, "HEAD");
}

function range(mode, base, prHead) {
  if (!mode) {
    const head = revision("rev-parse", "--revs-only", "HEAD");
    return [head || emptyTree(), revision("write-tree")];
  }
  if (mode === "--all") return [emptyTree(), "HEAD"];
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("Expected a base commit SHA");
  if (mode === "--pr") {
    const parents = revision("show", "-s", "--format=%P", "HEAD").split(" ");
    return [prBase(parents, base, prHead), "HEAD"];
  }
  if (mode === "--push") {
    // A new branch or force push can leave the old tip outside the fetched history.
    const type = git(["cat-file", "--batch-check=%(objecttype)"], base + "\n").toString().trim();
    return [type === "commit" ? base : emptyTree(), "HEAD"];
  }
  throw new Error("Expected --pr BASE, --push BASE or --all");
}

function ignorePatterns(tree, custom) {
  const files = custom ? [custom] : [".file-token-limit.ignore", "scripts/file-token-limit.ignore"];
  for (const file of files) {
    const entry = revision("--literal-pathspecs", "ls-tree", tree, "--", file);
    if (!entry) continue;
    if (!/^100(644|755) blob /.test(entry)) throw new Error("Expected a regular ignore file");
    return revision("cat-file", "blob", tree + ":" + file)
      .split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  }
  if (custom) throw new Error("Missing ignore file");
  return [];
}

function matches(path, pattern) {
  const directory = pattern.endsWith("/");
  const glob = directory ? pattern.slice(0, -1) : pattern;
  if (!directory) return matchesGlob(glob.includes("/") ? path : basename(path), glob);
  const dirs = path.split("/").slice(0, -1);
  return dirs.some((dir, i) => matchesGlob(glob.includes("/") ? dirs.slice(0, i + 1).join("/") : dir, glob));
}

function size(oid) {
  return Number(revision("cat-file", "-s", oid));
}

export function check(base, tree, limit, ignoreFile) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid byte limit");
  const patterns = ignorePatterns(tree, ignoreFile);
  // Renames count as new paths. Never read a working-tree file or follow a link.
  const diff = git(["diff", "--raw", "--no-abbrev", "--no-renames", "-z", base, tree, "--"]);
  const fields = new TextDecoder("utf-8", { fatal: true }).decode(diff).split("\0");
  const errors = [];
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [before, after, oldId, id] = fields[i].slice(1).split(" ");
    const path = fields[i + 1];
    if (!after.startsWith("100") || oldId === id) continue;
    const bytes = size(id);
    if (bytes <= limit) continue;
    const previous = before.startsWith("100") ? size(oldId) : 0;
    if (bytes < previous || patterns.some(pattern => matches(path, pattern))) continue;
    const attrs = git(["check-attr", "--source=" + tree, "-z", "linguist-generated", "--", path]);
    if (["set", "true"].includes(attrs.toString().split("\0")[2])) continue;
    if (git(["cat-file", "blob", id]).subarray(0, 8192).includes(0)) continue;
    const maximum = Math.max(limit, previous - 1);
    errors.push(JSON.stringify(path) + " has " + bytes + " bytes. Reduce to " + maximum + " or fewer.");
  }
  return errors;
}

if (import.meta.main) {
  const [base, tree] = range(...process.argv.slice(2));
  const limit = Number(process.env.TOKEN_LIMIT ?? 5000) * 4;
  const errors = check(base, tree, limit, process.env.IGNORE_FILE);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  }
}
