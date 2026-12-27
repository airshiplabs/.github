import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const root = new URL("../.github/workflows/", import.meta.url);
const read = name => readFileSync(new URL(name + ".yml", root), "utf8");
const tools = [
  "agent-loop-preflight", "check-rust", "check-swift", "check-ts",
  "file-token-limit", "gitleaks", "semgrep", "tla", "zizmor",
];

// actionlint verifies the GitHub schema. Check the repository's stricter conventions here.
test("pin external actions and disable checkout credentials", () => {
  for (const file of readdirSync(root).filter(name => /\.ya?ml$/.test(name))) {
    const yaml = readFileSync(new URL(file, root), "utf8");
    for (const step of yaml.split(/^      - /m)) {
      const uses = step.match(/^(?:        )?uses: (.*)$/m)?.[1];
      if (!uses || uses.startsWith("./")) continue;
      assert.match(uses, /^[\w./-]+@[a-f0-9]{40} # v\d+\.\d+\.\d+$/, file);
      if (uses.startsWith("actions/checkout@")) {
        assert.match(step, /^          persist-credentials: false$/m, file);
      }
    }
  }
});

for (const tool of tools) {
  test(tool + " is callable with no default access and bounded jobs", () => {
    const yaml = read("reusable-" + tool);
    assert.match(yaml, /^on:\n  workflow_call:$/m);
    assert.match(yaml, /^permissions: \{\}$/m);
    assert.match(yaml, /^concurrency:/m);
    assert.doesNotMatch(yaml, /pull_request_target|workflow_run|continue-on-error:/);
    for (const step of yaml.split(/^      - /m)) {
      const run = step.split(/\brun: /)[1]?.split(/\n        \S/)[0];
      if (run) assert.doesNotMatch(run, /\$\{\{\s*github\.event\./);
    }
    const jobs = yaml.split("\njobs:\n")[1].split(/^  [\w-]+:\n/m).slice(1);
    assert.ok(jobs.length);
    for (const job of jobs) {
      assert.match(job, /^    timeout-minutes:/m);
      assert.match(job, /^    permissions:\n      contents: read/m);
    }
  });
}

test("file token limit keeps caller defaults and forwards both inputs to the action", () => {
  const yaml = read("reusable-file-token-limit");
  assert.ok(yaml.includes("token_limit: { type: number, default: 5000 }"));
  assert.ok(yaml.includes('ignore_file: { type: string, default: "" }'));
  assert.match(yaml, /^    name: File token limit$/m);
  const steps = yaml.split(/^      - /m);
  const checkout = steps.find(step => step.startsWith("uses: actions/checkout@"));
  assert.ok(checkout);
  assert.match(checkout, /^          fetch-depth: 0$/m);
  const action = steps.find(step => step.startsWith("uses: airshiplabs/file-token-limit@"));
  assert.ok(action);
  assert.ok(action.includes("token-limit: ${{ inputs.token_limit }}"));
  assert.ok(action.includes("ignore-file: ${{ inputs.ignore_file }}"));
});

test("report uploads exclude fork PRs and dependency bots, even after scanner failure", () => {
  for (const tool of ["zizmor", "gitleaks", "semgrep"]) {
    const yaml = read("reusable-" + tool);
    assert.ok(yaml.includes("test -s " + tool + ".sarif"));
    const upload = yaml.split("- name: Upload SARIF\n")[1];
    assert.ok(upload.includes("always() && inputs.upload_sarif && hashFiles('" + tool + ".sarif') != ''"));
    assert.ok(upload.includes("github.actor != 'dependabot[bot]' &&"));
    assert.ok(upload.includes("(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)"));
  }
});

test("only scheduled or manual main runs can reach preflight secrets", () => {
  const [config, logins] = read("reusable-agent-loop-preflight").split("\n  logins:\n");
  assert.doesNotMatch(config, /secrets\./);
  assert.match(logins, /github\.ref == 'refs\/heads\/main' &&\s+\(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\)/);
});

test("comment author needs write access before Claude receives credentials", t => {
  const dir = mkdtempSync(join(tmpdir(), "auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [auth, claude] = read("claude").split("\n  claude:\n");
  assert.doesNotMatch(auth, /secrets\./);
  assert.match(auth, /ACTOR: \$\{\{ github\.event\.comment\.user\.login \|\|/);
  assert.match(claude, /needs: authorize\n    if: needs\.authorize\.outputs\.allowed == 'true'/);
  const script = auth.split("        run: |\n")[1];
  for (const role of ["admin", "maintain", "write", "triage", "read", "none"]) {
    const output = join(dir, role);
    execFileSync("bash", ["--noprofile", "--norc", "-c", [
      'gh() { test "$2" = "repos/org/project/collaborators/author/permission" && echo "$ROLE"; }',
      script,
    ].join("\n")], {
      encoding: "utf8",
      env: { ROLE: role, GH_REPO: "org/project", ACTOR: "author", GITHUB_OUTPUT: output },
    });
    assert.match(readFileSync(output, "utf8"), ["admin", "maintain", "write"].includes(role) ? /allowed=true/ : /allowed=false/);
  }
});

const repo = new URL("../", import.meta.url);

test("zizmor audits workflows and actions", () => {
  execFileSync("scripts/check-zizmor.sh", { cwd: repo, stdio: "inherit" });
});

test("zizmor checks the staged workflow even when fixed on disk", (t) => {
  try {
    execFileSync("scripts/test-zizmor.sh", { cwd: repo, stdio: "inherit" });
  } catch (error) {
    if (error.status === 77 && process.env.CI === "true") {
      t.skip("zizmor runs in the dedicated CI job");
      return;
    }
    throw error;
  }
});
