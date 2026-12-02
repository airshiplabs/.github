import { pathToFileURL } from "node:url";

const TYPE_FOR_LABEL = {
  bug: "Bug",
  enhancement: "Feature",
  feature: "Feature",
  task: "Task",
  epic: "Epic",
  idea: "Idea",
};

export function fixFor(issue) {
  const typeWordLabels = issue.labels.nodes.filter((l) => TYPE_FOR_LABEL[l.name.toLowerCase()]);
  const removeLabelIds = typeWordLabels.map((l) => l.id);
  if (issue.issueType) {
    return { setType: null, removeLabelIds, outcome: removeLabelIds.length ? "labelRemoved" : "compliant" };
  }
  const typesNamed = [...new Set(typeWordLabels.map((l) => TYPE_FOR_LABEL[l.name.toLowerCase()]))];
  if (typesNamed.length === 0) return { setType: null, removeLabelIds: [], outcome: "untyped" };
  if (typesNamed.length > 1) return { setType: null, removeLabelIds: [], outcome: "conflictingLabels" };
  return { setType: typesNamed[0], removeLabelIds, outcome: "typedFromLabel" };
}

const ORG = process.env.ORG || "airshiplabs";
const DRY_RUN = process.env.DRY_RUN === "true";
const TOKEN = process.env.GITHUB_TOKEN;
const SEARCH_RESULT_CAP = 1000;
const MAX_ATTEMPTS = 4;

async function gql(query, variables, attempt = 1) {
  try {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    if (res.status >= 500 || res.status === 429) throw Object.assign(new Error(`GraphQL ${res.status}`), { transient: true });
    let body;
    try { body = JSON.parse(text); } catch { throw Object.assign(new Error(`GraphQL ${res.status}: non-JSON body`), { transient: true }); }
    if (!res.ok || body.errors) throw new Error(`GraphQL ${res.status}: ${JSON.stringify(body.errors ?? body)}`);
    return body.data;
  } catch (err) {
    const transient = err.transient || err instanceof TypeError;
    if (!transient || attempt >= MAX_ATTEMPTS) throw err;
    console.warn(`gql attempt ${attempt} failed (${err.message}); retrying`);
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    return gql(query, variables, attempt + 1);
  }
}

const ISSUE_TYPES = `query($org: String!) {
  organization(login: $org) { issueTypes(first: 50) { nodes { id name } } }
}`;

const OPEN_ISSUES = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on Issue { id issueType { name } labels(first: 100) { nodes { id name } } } }
  }
}`;

const SET_TYPE = `mutation($issue: ID!, $type: ID!) {
  updateIssue(input: { id: $issue, issueTypeId: $type }) { issue { id } }
}`;

const REMOVE_LABELS = `mutation($issue: ID!, $labels: [ID!]!) {
  removeLabelsFromLabelable(input: { labelableId: $issue, labelIds: $labels }) { clientMutationId }
}`;

async function applyRuleToOpenIssues() {
  if (!TOKEN) throw new Error("GITHUB_TOKEN is required");
  const typeIdByName = Object.fromEntries(
    (await gql(ISSUE_TYPES, { org: ORG })).organization.issueTypes.nodes.map((t) => [t.name, t.id]),
  );
  for (const name of new Set(Object.values(TYPE_FOR_LABEL))) {
    if (!typeIdByName[name]) throw new Error(`Org ${ORG} has no Issue type "${name}"`);
  }

  const counts = { compliant: 0, typedFromLabel: 0, labelRemoved: 0, untyped: 0, conflictingLabels: 0 };
  let after = null;
  do {
    const { search } = await gql(OPEN_ISSUES, { q: `org:${ORG} is:open is:issue archived:false`, after });
    if (search.issueCount > SEARCH_RESULT_CAP) throw new Error(`${search.issueCount} open issues; GitHub search returns at most ${SEARCH_RESULT_CAP}`);
    for (const issue of search.nodes) {
      if (!issue.id) continue;
      const fix = fixFor(issue);
      counts[fix.outcome]++;
      if (DRY_RUN) continue;
      if (fix.setType) await gql(SET_TYPE, { issue: issue.id, type: typeIdByName[fix.setType] });
      if (fix.removeLabelIds.length) await gql(REMOVE_LABELS, { issue: issue.id, labels: fix.removeLabelIds });
    }
    after = search.pageInfo.hasNextPage ? search.pageInfo.endCursor : null;
  } while (after);

  const prefix = DRY_RUN ? "DRY RUN (nothing written): would have " : "";
  console.log(`${prefix}set the type from a label on ${counts.typedFromLabel} issues, removed type-word labels from ${counts.labelRemoved} typed issues`);
  console.log(`Left alone: ${counts.untyped} untyped with no type-word label, ${counts.conflictingLabels} untyped with labels naming different types, ${counts.compliant} compliant`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await applyRuleToOpenIssues();
