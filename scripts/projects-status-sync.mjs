// Projects status sync: keeps the 🚀 Airship Labs project complete and its
// review Status current. No dependencies; Node 18+.
//
// It adds every open issue and PR in the org that the project lacks, and
// leaves their Status to the project's own workflows.
//
// The only Status it writes: an issue with an open, non-draft linked PR moves
// to In review (unless Done or Blocked), and back to In progress when all its
// open linked PRs are drafts. With no open linked PRs it is left alone. People
// and agents set every other Status on the project directly.
//
// Env: GITHUB_TOKEN (required), PROJECT_NUMBER, DRY_RUN=true to only read and
// log what would change.
//
// Logs are counts only, plus repo names for search coverage. This runs in a
// public repo, so it never prints titles, tokens, headers, or env values.

const ORG = process.env.ORG || "airshiplabs";
const PROJECT_NUMBER = Number(process.env.PROJECT_NUMBER);
const DRY_RUN = process.env.DRY_RUN === "true";
const TOKEN = process.env.GITHUB_TOKEN;

if (!TOKEN || !PROJECT_NUMBER) {
  throw new Error("GITHUB_TOKEN and PROJECT_NUMBER are required");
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

const SET = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
}`;

// Status for an issue from its linked PRs, or null to leave it alone.
function reviewStatus(item) {
  const open = (item.content.closedByPullRequestsReferences?.nodes || []).filter((pr) => pr?.state === "OPEN");
  const status = (item.fieldValueByName?.name || "").trim().toLowerCase();
  if (open.some((pr) => !pr.isDraft)) return ["done", "in review", "blocked"].includes(status) ? null : "in review";
  if (open.length > 0 && status === "in review") return "in progress";
  return null;
}

const review = { toInReview: 0, toInProgress: 0 };
const stats = { draftsSkipped: 0, noAccessSkipped: 0, openOrgItemsAdded: 0 };

const project = await loadProject(PROJECT_NUMBER);
console.log(`Project #${PROJECT_NUMBER}: ${project.items.length} items`);

const statusOption = (name) => {
  const option = project.field?.options.find((o) => o.name.toLowerCase() === name);
  if (!option) throw new Error(`Project #${PROJECT_NUMBER} has no Status option "${name}"`);
  return option;
};

const onProject = new Set(); // content ids
for (const item of project.items) {
  if (item.type === "DRAFT_ISSUE") { stats.draftsSkipped++; continue; }
  if (!item.content?.id) { stats.noAccessSkipped++; continue; } // REDACTED: token can't see the repo
  onProject.add(item.content.id);
  if (item.type !== "ISSUE" || item.isArchived) continue;
  const next = reviewStatus(item);
  if (!next) continue;
  const option = statusOption(next);
  review[next === "in review" ? "toInReview" : "toInProgress"]++;
  if (!DRY_RUN) await gql(SET, { project: project.id, item: item.id, field: project.field.id, option: option.id });
}

const ADD = `mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
}`;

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

async function addOpenOrgItemsMissingFromProject(kind) {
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
      if (!id || onProject.has(id)) continue;
      stats.openOrgItemsAdded++;
      if (!DRY_RUN) await gql(ADD, { project: project.id, content: id });
    }
    after = search.pageInfo.hasNextPage ? search.pageInfo.endCursor : null;
  } while (after);
  console.log(`search ${SEARCH_LOG_LABEL[kind]} issueCount=${issueCount} fetched=${fetched}`);
}

await addOpenOrgItemsMissingFromProject("issue");
await addOpenOrgItemsMissingFromProject("pr");

const repoNames = [...new Set([...openOrgRepos.issue.keys(), ...openOrgRepos.pr.keys()])].sort();
for (const name of repoNames) {
  console.log(`repo ${name} issues=${openOrgRepos.issue.get(name) ?? 0} prs=${openOrgRepos.pr.get(name) ?? 0}`);
}

const prefix = DRY_RUN ? "DRY RUN (nothing written): would have " : "";
console.log(`${prefix}added ${stats.openOrgItemsAdded} open org issues and PRs the project lacked`);
console.log(`${prefix}moved ${review.toInReview} issues to In review, ${review.toInProgress} back to In progress`);
console.log(`Also: drafts skipped ${stats.draftsSkipped}, not accessible ${stats.noAccessSkipped}`);
