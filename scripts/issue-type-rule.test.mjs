import { test } from "node:test";
import assert from "node:assert/strict";
import { fixFor } from "./issue-type-rule.mjs";

const label = (name) => ({ id: `id-${name}`, name });
const issue = (typeName, ...labelNames) => ({
  issueType: typeName ? { name: typeName } : null,
  labels: { nodes: labelNames.map(label) },
});

test("an untyped issue takes its type from a type-word label and loses the label", () => {
  assert.deepEqual(fixFor(issue(null, "enhancement", "seo")), {
    setType: "Feature",
    removeLabelIds: ["id-enhancement"],
    outcome: "typedFromLabel",
  });
});

test("each type-word label maps to its Issue type", () => {
  const typeOf = (name) => fixFor(issue(null, name)).setType;
  assert.equal(typeOf("bug"), "Bug");
  assert.equal(typeOf("enhancement"), "Feature");
  assert.equal(typeOf("feature"), "Feature");
  assert.equal(typeOf("task"), "Task");
  assert.equal(typeOf("epic"), "Epic");
  assert.equal(typeOf("idea"), "Idea");
});

test("label names match whatever their case", () => {
  assert.equal(fixFor(issue(null, "Bug")).setType, "Bug");
});

test("two labels for the same type set that type and both come off", () => {
  assert.deepEqual(fixFor(issue(null, "enhancement", "feature")), {
    setType: "Feature",
    removeLabelIds: ["id-enhancement", "id-feature"],
    outcome: "typedFromLabel",
  });
});

test("a typed issue keeps its type and loses a label that repeats it", () => {
  assert.deepEqual(fixFor(issue("Bug", "bug", "owner:devin")), {
    setType: null,
    removeLabelIds: ["id-bug"],
    outcome: "labelRemoved",
  });
});

test("a typed issue keeps its type and loses a label that contradicts it", () => {
  assert.deepEqual(fixFor(issue("Task", "enhancement")), {
    setType: null,
    removeLabelIds: ["id-enhancement"],
    outcome: "labelRemoved",
  });
});

test("an untyped issue whose labels name different types is left alone", () => {
  assert.deepEqual(fixFor(issue(null, "bug", "enhancement")), {
    setType: null,
    removeLabelIds: [],
    outcome: "conflictingLabels",
  });
});

test("an untyped issue with no type-word label is left alone", () => {
  assert.deepEqual(fixFor(issue(null, "seo")), {
    setType: null,
    removeLabelIds: [],
    outcome: "untyped",
  });
});

test("a typed issue with no type-word label needs nothing", () => {
  assert.deepEqual(fixFor(issue("Feature", "seo")), {
    setType: null,
    removeLabelIds: [],
    outcome: "compliant",
  });
});
