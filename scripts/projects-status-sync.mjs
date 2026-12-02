// Projects status sync: adds every issue and PR on the source projects to the
// roll-up project, and copies each item's Status. It also adds every other
// open issue and PR in the org, Status untouched. No dependencies; Node 18+.
//
// The only write to the source projects: an issue with an open, non-draft
// linked PR moves to In review (unless Done or Blocked), and back to In
// progress when all its open linked PRs are drafts. With no open linked PRs
// it is left alone.
//
// Env: GITHUB_TOKEN (required), ROLLUP_PROJECT_NUMBER, SOURCE_PROJECT_NUMBERS
// (comma-separated, earlier wins if an item is on several), DRY_RUN=true to
// only read and log what would change.
//
// Logs are counts only, plus repo names for search coverage. This runs in a
// public repo, so it never prints titles, tokens, headers, or env values.

const ORG = process.env.ORG || "airshiplabs";
const ROLLUP = Number(process.env.ROLLUP_PROJECT_NUMBER);
const SOURCES = (process.env.SOURCE_PROJECT_NUMBERS || "").split(",").map(Number).filter(Boolean);
const DRY_RUN = process.env.DRY_RUN === "true";
const TOKEN = process.env.GITHUB_TOKEN;
const ROLLUP_STATUSES = ["Todo", "In Progress", "Blocked", "In review", "Done"]; // anything else maps to Todo

if (!TOKEN || !ROLLUP || SOURCES.length === 0) {
  throw new Error("GITHUB_TOKEN, ROLLUP_PROJECT_NUMBER and SOURCE_PROJECT_NUMBERS are required");
}

// Retries transient GitHub errors (5xx, HTML error pages, dropped sockets),
// which caused every failed scheduled run so far.
async function gql(query, variables, attempt = 1) {
  try {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    if (res.status >= 500 || res.status === 429) throw Object.assign(new Error(`GraphQL ${res.status}`), { retry: true });
    let body;
    try { body = JSON.parse(text); } catch { throw Object.assign(new Error(`GraphQL ${res.status}: non-JSON body`), { retry: true }); }
    if (!res.ok || body.errors) throw new Error(`GraphQL ${res.status}: ${JSON.stringify(body.errors ?? body)}`);
    return body.data;
  } catch (err) {
    const transient = err.retry || err instanceof TypeError; // fetch failed / socket closed
    if (!transient || attempt >= 4) throw err;
    console.warn(`gql attempt ${attempt} failed (${err.message}); retrying`);
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    return gql(query, variables, attempt + 1);
  }
}

const ITEMS = `query($org: String!, $number: Int!, $after: String) {
  organization(login: $org) { projectV2(number: $number) {
    id
    field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } }
    items(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id type isArchived
        content {
          ... on Issue { id closedByPullRequestsReferences(first: 20) { nodes { state isDraft } } }
          ... on PullRequest { id }
        }
        fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
      }
    }
  } }
}`;

async function loadProject(number) {
  let project, after = null;
  const items = [];
  do {
    const p = (await gql(ITEMS, { org: ORG, number, after })).organization.projectV2;
    if (!p) throw new Error(`Project #${number} not found or not accessible`);
    project = p;
    items.push(...p.items.nodes);
    after = p.items.pageInfo.hasNextPage ? p.items.pageInfo.endCursor : null;
  } while (after);
  return { id: project.id, field: project.field, items };
}

// Source Status name -> roll-up Status name (case-insensitive; else Todo).
function mapStatus(name) {
  const match = ROLLUP_STATUSES.find((s) => s.toLowerCase() === (name || "").trim().toLowerCase());
  return match || "Todo";
}

const SET = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
}`;

// Source Status for an issue from its linked PRs, or null to leave it alone.
function reviewStatus(item) {
  const open = (item.content.closedByPullRequestsReferences?.nodes || []).filter((pr) => pr?.state === "OPEN");
  const status = (item.fieldValueByName?.name || "").trim().toLowerCase();
  if (open.some((pr) => !pr.isDraft)) return ["done", "in review", "blocked"].includes(status) ? null : "in review";
  if (open.length > 0 && status === "in review") return "in progress";
  return null;
}

const review = { toInReview: 0, toInProgress: 0 };
const stats = { added: 0, statusChanged: 0, unchanged: 0, draftsSkipped: 0, noAccessSkipped: 0, archivedSkipped: 0, onSeveralProjects: 0, openOrgItemsAdded: 0 };

// 1. Desired Status per issue/PR, from the source projects.
const desired = new Map(); // content id -> roll-up Status name
for (const number of SOURCES) {
  const { id, field, items } = await loadProject(number);
  // 1a. In review from linked PRs, written to the source project first so the
  // roll-up picks it up in this same run.
  const sourceOption = (name) => {
    const option = field?.options.find((o) => o.name.toLowerCase() === name);
    if (!option) throw new Error(`Source project #${number} has no Status option "${name}"`);
    return option;
  };
  for (const item of items) {
    if (item.type !== "ISSUE" || item.isArchived || !item.content?.id) continue;
    const next = reviewStatus(item);
    if (!next) continue;
    const option = sourceOption(next);
    review[next === "in review" ? "toInReview" : "toInProgress"]++;
    if (!DRY_RUN) await gql(SET, { project: id, item: item.id, field: field.id, option: option.id });
    item.fieldValueByName = { name: option.name };
  }
  for (const item of items) {
    if (item.type === "DRAFT_ISSUE") { stats.draftsSkipped++; continue; }
    if (!item.content?.id) { stats.noAccessSkipped++; continue; } // REDACTED: token can't see the repo
    if (desired.has(item.content.id)) { stats.onSeveralProjects++; continue; }
    desired.set(item.content.id, mapStatus(item.fieldValueByName?.name));
  }
  console.log(`Source project #${number}: ${items.length} items`);
}

// 2. Current roll-up state.
const rollup = await loadProject(ROLLUP);
const optionId = Object.fromEntries((rollup.field?.options || []).map((o) => [o.name, o.id]));
for (const s of ROLLUP_STATUSES) {
  if (!optionId[s]) throw new Error(`Roll-up project #${ROLLUP} has no Status option "${s}"`);
}
const current = new Map(); // content id -> { itemId, status, isArchived }
for (const item of rollup.items) {
  if (item.content?.id) current.set(item.content.id, { itemId: item.id, status: item.fieldValueByName?.name ?? null, isArchived: item.isArchived });
}
console.log(`Roll-up project #${ROLLUP}: ${rollup.items.length} items`);

// 3. Add missing items, then set Status only where it differs.
const ADD = `mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) {
    item { id isArchived fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } }
  }
}`;

for (const [contentId, status] of desired) {
  let target = current.get(contentId);
  if (!target) {
    stats.added++;
    if (DRY_RUN) { stats.statusChanged++; continue; }
    const item = (await gql(ADD, { project: rollup.id, content: contentId })).addProjectV2ItemById.item;
    target = { itemId: item.id, status: item.fieldValueByName?.name ?? null, isArchived: item.isArchived };
  }
  if (target.isArchived) { stats.archivedSkipped++; continue; }
  if (target.status === status) { stats.unchanged++; continue; }
  stats.statusChanged++;
  if (!DRY_RUN) await gql(SET, { project: rollup.id, item: target.itemId, field: rollup.field.id, option: optionId[status] });
}

const OPEN_IN_ORG = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on Issue { id repository { name } }
      ... on PullRequest { id repository { name } }
    }
  }
}`;
const SEARCH_RESULT_CAP = 1000;
const SEARCH_LOG_LABEL = { issue: "issues", pr: "prs" };
// Repo name -> count of open items this search returned. Names only; no titles.
const openOrgRepos = { issue: new Map(), pr: new Map() };

async function addOpenOrgItemsMissingFromRollup(kind) {
  let after = null;
  let issueCount = 0;
  let fetched = 0;
  do {
    const { search } = await gql(OPEN_IN_ORG, { q: `org:${ORG} is:open is:${kind} archived:false`, after });
    issueCount = search.issueCount;
    if (search.issueCount > SEARCH_RESULT_CAP) throw new Error(`${search.issueCount} open ${kind} results; GitHub search returns at most ${SEARCH_RESULT_CAP}`);
    fetched += search.nodes.length;
    for (const { id, repository } of search.nodes) {
      const name = repository?.name;
      if (name) openOrgRepos[kind].set(name, (openOrgRepos[kind].get(name) ?? 0) + 1);
      if (!id || current.has(id) || desired.has(id)) continue;
      stats.openOrgItemsAdded++;
      if (!DRY_RUN) await gql(ADD, { project: rollup.id, content: id });
    }
    after = search.pageInfo.hasNextPage ? search.pageInfo.endCursor : null;
  } while (after);
  console.log(`search ${SEARCH_LOG_LABEL[kind]} issueCount=${issueCount} fetched=${fetched}`);
}

await addOpenOrgItemsMissingFromRollup("issue");
await addOpenOrgItemsMissingFromRollup("pr");

const repoNames = [...new Set([...openOrgRepos.issue.keys(), ...openOrgRepos.pr.keys()])].sort();
for (const name of repoNames) {
  console.log(`repo ${name} issues=${openOrgRepos.issue.get(name) ?? 0} prs=${openOrgRepos.pr.get(name) ?? 0}`);
}

console.log(`${DRY_RUN ? "DRY RUN (nothing written): would have " : ""}added ${stats.openOrgItemsAdded} open org issues and PRs that are on no source project`);
console.log(`${DRY_RUN ? "DRY RUN (nothing written): would have " : ""}moved ${review.toInReview} source issues to In review, ${review.toInProgress} back to In progress`);
console.log(`${DRY_RUN ? "DRY RUN (nothing written): would have " : ""}added ${stats.added}, statuses changed ${stats.statusChanged}, drafts skipped ${stats.draftsSkipped}`);
console.log(`Also: unchanged ${stats.unchanged}, not accessible ${stats.noAccessSkipped}, archived in roll-up ${stats.archivedSkipped}, on several source projects ${stats.onSeveralProjects}`);
