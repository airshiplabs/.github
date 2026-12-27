import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const version = "1.7.4";
export const checksum = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
const url = "https://github.com/tlaplus/tlaplus/releases/download/v" + version + "/tla2tools.jar";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function downloadJar() {
  const attempts = 3;
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) await delay(500 * (attempt - 1));
    let response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === attempts) throw error;
      continue;
    }
    await response.body?.cancel();
    if (attempt === attempts || (response.status !== 429 && response.status < 500)) {
      throw new Error("TLC download failed with HTTP " + response.status);
    }
  }
}

export async function cachedJar(cache) {
  mkdirSync(cache, { recursive: true });
  const jar = join(cache, "tla2tools.jar");
  const existing = lstatSync(jar, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isFile() && sha256(readFileSync(jar)) === checksum) return jar;
    rmSync(jar, { recursive: true, force: true });
  }

  const bytes = await downloadJar();
  if (sha256(bytes) !== checksum) throw new Error("TLC download checksum mismatch");

  // Stage on the same filesystem so concurrent readers see only a complete jar.
  const staging = mkdtempSync(join(cache, "download-"));
  try {
    const file = join(staging, "tla2tools.jar");
    writeFileSync(file, bytes);
    renameSync(file, jar);
    return jar;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function resolveJar() {
  const { TLA_VERSION, TLA2TOOLS_JAR, TLA2TOOLS_SHA256 } = process.env;
  if (TLA_VERSION !== undefined && TLA_VERSION !== version) {
    throw new Error("Unsupported TLA+ tools version. Expected " + version);
  }
  if (!TLA2TOOLS_JAR) return cachedJar(join(homedir(), ".cache", "tlc", version));
  const jar = realpathSync(TLA2TOOLS_JAR);
  if (!lstatSync(jar).isFile()) throw new Error("Expected a local jar file");
  if (TLA2TOOLS_SHA256 !== undefined && sha256(readFileSync(jar)) !== TLA2TOOLS_SHA256) {
    throw new Error("Local TLC jar checksum mismatch");
  }
  return jar;
}

export function expectedError(name, config) {
  const headers = [...config.matchAll(/^[ \t]*\\\*[ \t]*expect:([^\r\n]*)/gm)];
  const expected = headers[0]?.[1].trim();
  if (headers.length > 1 || expected === "") throw new Error("Invalid expect header in " + name);
  return expected;
}

export function judge(name, expected, status, output) {
  const violates = name.endsWith(".violates.cfg");
  const completed = output.includes("Model checking completed. No error has been found.");
  if (!violates && !expected) return status === 0 && completed;
  if (status === null || status === 0 || completed) return false;
  if (violates && status !== 12 && status !== 13) return false;
  return !expected || output.includes(expected);
}

function configs(path) {
  const root = resolve(path);
  const rel = relative(process.cwd(), root);
  if (rel === ".." || rel.startsWith(".." + sep) || realpathSync(root) !== root) {
    throw new Error("Expected a spec directory inside the repository without symlinks");
  }
  const files = readdirSync(root, { recursive: true, withFileTypes: true });
  const result = [];
  for (const file of files) {
    if (file.isSymbolicLink()) throw new Error("Unexpected symlink in " + path);
    if (file.isFile() && file.name.endsWith(".cfg")) result.push(join(file.parentPath, file.name));
  }
  if (!result.length) throw new Error("No TLC configs in " + path);
  return result;
}

function check(jar, config) {
  const name = basename(config);
  const module = name.split(".")[0];
  if (!/^[A-Za-z0-9_]+$/.test(module)) throw new Error("Invalid module name in " + name);
  const scratch = mkdtempSync(join(tmpdir(), "tlc-"));
  try {
    const work = join(scratch, "spec");
    cpSync(dirname(config), work, { recursive: true });
    const expected = expectedError(name, readFileSync(join(work, name), "utf8"));
    const result = spawnSync("java", [
      "-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-workers", "auto",
      "-metadir", join(scratch, "states"), "-config", name, module + ".tla",
    ], { cwd: work, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.error) throw result.error;
    const output = result.stdout + "\n" + result.stderr;
    const label = relative(process.cwd(), config);
    if (judge(name, expected, result.status, output)) {
      console.log("ok", label);
    } else {
      console.error("FAIL", label, result.signal ?? result.status, output);
      process.exitCode = 1;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const paths = args.length ? args : (process.env.SPEC_PATHS ?? "specs").trim().split(/\s+/);
  if (paths.includes("")) throw new Error("Empty spec path");
  const files = new Set(paths.flatMap(configs).sort());
  const jar = await resolveJar();
  for (const file of files) check(jar, file);
}
