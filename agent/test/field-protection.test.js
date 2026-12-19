import test from "node:test";
import assert from "node:assert/strict";
import { importHarness } from "./helpers/import-fixture.js";
import { documentExecutionRiskFixture as fixture } from "./helpers/document-execution-risk-fixture.js";

const row = id => ({ _id: id, belonged_group: "Koun", urls: [{ id: "link-" + id, type: "MAIN", source: "GROUP_URL", url: "alpha" }], metadata: 1 });
const operation = id => ({ database: "test", collection: "members", operation: "updateOne", filter: { _id: id, belonged_group: "Koun", "urls.0.id": "link-" + id, "urls.0.type": "MAIN", "urls.0.source": "GROUP_URL", "urls.0.url": "alpha" }, update: { $set: { "urls.0.url": "koun" } } });
async function normal(transaction = false) {
  const h = importHarness(); for (const id of ["a", "b"]) h.state.rows.set(h.key(id), row(id));
  const plan = await h.run(transaction ? { mode: "prepare", kind: "transaction", database: "test", operations: [operation("a"), operation("b")] } : { mode: "prepare", ...operation("a") });
  return { h, plan, run: mode => h.run({ mode, mutationId: plan.mutationId, planHash: plan.planHash, confirmation: mode === "commit" ? "确认执行" : "确认回滚" }) };
}
for (const transaction of [false, true]) test(`normal field ${transaction ? "transaction" : "document"} commit and rollback preserve unrelated changes`, async () => {
  const { h, plan, run } = await normal(transaction); assert.equal(plan.protectionMode, "derived_fields_v1");
  h.state.rows.get(h.key("a")).metadata = 2; await run("commit");
  assert.equal(h.state.rows.get(h.key("a")).urls[0].url, "koun");
  h.state.rows.get(h.key("a")).metadata = 3; await run("rollback");
  assert.equal(h.state.rows.get(h.key("a")).urls[0].url, "alpha"); assert.equal(h.state.rows.get(h.key("a")).metadata, 3);
});

test("field unset and its rollback preserve unrelated later values", async () => {
  const h = importHarness(); h.state.rows.set(h.key("a"), row("a")); const r = operation("a"); r.update = { $unset: { "urls.0.url": "" } };
  const p = await h.run({ mode: "prepare", ...r }); assert.equal(p.protectionMode, "derived_fields_v1");
  await h.run({ mode: "commit", mutationId: p.mutationId, planHash: p.planHash, confirmation: "确认执行" });
  assert.equal(Object.hasOwn(h.state.rows.get(h.key("a")).urls[0], "url"), false);
  h.state.rows.get(h.key("a")).metadata = "later";
  await h.run({ mode: "rollback", mutationId: p.mutationId, planHash: p.planHash, confirmation: "确认回滚" });
  assert.equal(h.state.rows.get(h.key("a")).urls[0].url, "alpha"); assert.equal(h.state.rows.get(h.key("a")).metadata, "later");
});
for (const field of ["group", "id", "type", "source", "url", "uuid"]) test(`normal protected ${field} changes refuse`, async () => {
  const { h, run } = await normal(); const r = h.state.rows.get(h.key("a"));
  if (field === "group") r.belonged_group = "other"; else if (field === "uuid") h.state.collectionUuid = "recreated"; else r.urls[0][field] = "changed";
  await assert.rejects(run("commit")); assert.notEqual(h.state.rows.get(h.key("a")).urls[0].url, "koun");
});
test("whole transaction aborts if the second field write fails", async () => {
  const { h, run } = await normal(true); h.state.failUpdateAt = 2;
  await assert.rejects(run("commit")); for (const id of ["a", "b"]) assert.equal(h.state.rows.get(h.key(id)).urls[0].url, "alpha");
});

test("ObjectId targets, appended unrelated entries, and field rollback preserve BSON and unrelated data", async () => {
  const h = importHarness({ legacyBson: true }), id = { $oid: "507f1f77bcf86cd799439011" }, doc = row("placeholder");
  doc._id = id; doc.urls[0].id = { $oid: "507f1f77bcf86cd799439012" }; h.state.rows.set(h.key(id), doc);
  const r = operation("placeholder"); r.filter._id = id; r.filter["urls.0.id"] = doc.urls[0].id;
  const p = await h.run({ mode: "prepare", ...r }); assert.equal(p.protectionMode, "derived_fields_v1");
  h.state.rows.get(h.key(id)).urls.push({ id: "other", type: "OTHER", source: "other", url: "retained" });
  await h.run({ mode: "commit", mutationId: p.mutationId, planHash: p.planHash, confirmation: "确认执行" });
  h.state.rows.get(h.key(id)).metadata = 8;
  await h.run({ mode: "rollback", mutationId: p.mutationId, planHash: p.planHash, confirmation: "确认回滚" });
  assert.equal(h.state.rows.get(h.key(id)).urls[0].url, "alpha"); assert.equal(h.state.rows.get(h.key(id)).urls[1].url, "retained"); assert.equal(h.state.rows.get(h.key(id)).metadata, 8);
});

test("array target reorder, duplicate identity and related BSON type changes refuse", async () => {
  for (const change of ["reorder", "duplicate", "type"]) {
    const { h, run } = await normal(); const r = h.state.rows.get(h.key("a"));
    if (change === "reorder") r.urls.unshift({ id: "other", type: "OTHER", source: "other", url: "retained" });
    else if (change === "duplicate") r.urls.push({ ...r.urls[0] }); else r.urls[0].id = { $oid: "507f1f77bcf86cd799439011" };
    await assert.rejects(run("commit"));
  }
});

test("arbitrary predicates and non-idempotent updates keep strict normal protection", async () => {
  for (const mutate of [r => { r.filter.metadata = { $in: [1, 2] }; }, r => { r.update = { $inc: { metadata: 1 } }; }]) {
    const h = importHarness(); h.state.rows.set(h.key("a"), row("a")); const r = operation("a"); mutate(r);
    const p = await h.run({ mode: "prepare", ...r }); assert.equal(p.protectionMode, "strict_document");
  }
});

test("expired reserved review gets new independent field revision, closes original and old candidate", async t => {
  const x = await fixture(t, { replacement: true, transaction: true, editRow: r => row(r._id), editOperation: r => ({ ...operation(r.filter._id), purpose: r.purpose }) });
  const previous = await x.prepare(); await x.approve(previous);
  x.f.call("execution_risk_reserve", { riskPlanId: previous.riskPlanId, reviewHash: previous.reviewHash });
  const oldBytes = x.f.store.get("execution_risk", previous.riskPlanId, x.f.auth.contextId, x.f.store.hash("scope", x.f.scope));
  x.f.advance(900001); x.f.h.state.rows.get(x.f.h.key("a")).metadata = 2;
  const revision = await x.pub({ mode: "prepare_field_revision", riskPlanId: previous.riskPlanId });
  assert.equal(revision.humanApproved, false); assert.notEqual(revision.riskPlanId, previous.riskPlanId);
  await assert.rejects(x.next(revision)); await x.approve(revision);
  x.f.h.state.rows.get(x.f.h.key("a")).metadata = 3;
  const child = await x.next(revision); assert.equal(child.result.retirement.closedTargets.length, 2);
  assert.equal((await x.next(revision)).mutationId, child.mutationId);
  await assert.rejects(x.next(previous));
  assert.deepEqual(x.f.store.get("execution_risk", previous.riskPlanId, x.f.auth.contextId, x.f.store.hash("scope", x.f.scope)), oldBytes);
  const run = async mode => {
    const request = { mutationId: child.mutationId, planHash: child.planHash, confirmation: mode === "commit" ? "确认执行" : "确认回滚" };
    const intent = x.f.call("intent", { route: "/mongodb/mutations/" + (mode === "commit" ? "execute" : "rollback"), request, identity: { instanceId: x.f.instance.id, ...request } });
    const execution = x.f.call("claim_execution", { id: intent.id, operationId: "field-" + mode, attempt: intent.executionAttempt });
    return x.f.h.run({ ...request, mode, _businessExecution: execution });
  };
  x.f.h.state.rows.get(x.f.h.key("a")).metadata = 4; await run("commit");
  x.f.h.state.rows.get(x.f.h.key("a")).metadata = 5; await run("rollback");
  assert.equal(x.f.h.state.rows.get(x.f.h.key("a")).metadata, 5);
  assert.equal(x.f.h.state.rows.get(x.f.h.key("a")).urls[0].url, "alpha");
});

test("field continuation concurrent/lost replies recover one child and never change approval", async t => {
  const x = await fixture(t, { field: true }), p = await x.prepare(); const approved = await x.approve(p);
  const dispatch = x.requestOptions.dispatch; let lose = true;
  x.requestOptions.dispatch = async (...args) => { const r = await dispatch(...args); if (lose && args[1].endsWith("execution-continue")) { lose = false; throw Error("isolated reply loss"); } return r; };
  await Promise.allSettled([x.next(p), x.next(p)]); x.f.reopen();
  const child = await x.next(p); assert.equal(child.mutationId, p.mutationId); assert.equal(child.planHash, p.planHash);
  assert.equal(child.approvalAuditId, approved.approvalAuditId); assert.equal(child.expiresAt, p.expiresAt);
});

test("unknown prior field child is fenced by independent revision and its late commit blocks the new child", async t => {
  const x = await fixture(t, { field: true }), p = await x.prepare(); await x.approve(p); const oldChild = await x.next(p), { f } = x;
  const req = { mutationId: oldChild.mutationId, planHash: oldChild.planHash, confirmation: "确认执行" };
  const intent = f.call("intent", { route: "/mongodb/mutations/execute", request: req, identity: { instanceId: f.instance.id, ...req } });
  f.call("claim_execution", { id: intent.id, operationId: "old-child-unknown", attempt: intent.executionAttempt });
  await assert.rejects(x.pub({ mode: "prepare_field_replacement_risk", id: intent.id }));
  const revision = await x.pub({ mode: "prepare_field_revision", riskPlanId: p.riskPlanId }); await x.approve(revision); const child = await x.next(revision);
  await assert.rejects(x.next(p));
  const file = "/tmp/remote-debug-agent/mutations/" + oldChild.mutationId + "/manifest.json", m = JSON.parse(f.h.files.get(file));
  m.status = "committed"; f.h.files.set(file, JSON.stringify(m));
  const request = { mutationId: child.mutationId, planHash: child.planHash, confirmation: "确认执行" };
  const next = f.call("intent", { route: "/mongodb/mutations/execute", request, identity: { instanceId: f.instance.id, ...request } });
  const execution = f.call("claim_execution", { id: next.id, operationId: "new-child-after-late", attempt: next.executionAttempt });
  await assert.rejects(f.h.run({ mode: "commit", ...request, _businessExecution: execution }), { code: "MONGODB_EXECUTION_REVIEW_CONFLICT" });
  assert.equal(f.h.state.rows.get(f.h.key("a")).value, "one");
});

test("failed retirement readback does not admit a field child", async t => {
  const x = await fixture(t, { field: true }), p = await x.prepare(); await x.approve(p); const dispatch = x.requestOptions.dispatch;
  x.requestOptions.dispatch = async (...args) => { const r = await dispatch(...args); if (args[1].endsWith("execution-verify")) r.retirement.closedTargets[0].receiptDigest = "0".repeat(64); return r; };
  await assert.rejects(x.next(p), { code: "BUSINESS_EXECUTION_RISK_REMOTE_CONFLICT" });
  assert.throws(() => x.f.call("intent", { route: "/mongodb/mutations/execute", request: { mutationId: p.mutationId, planHash: p.planHash }, identity: { instanceId: x.f.instance.id } }));
});

test("a positively published legacy candidate is retired by a new independently approved field revision", async t => {
  const x = await fixture(t, { replacement: true, editRow: r => row(r._id), editOperation: r => operation(r.filter._id) });
  const old = await x.prepare(); await x.approve(old); const previousChild = await x.next(old);
  const next = await x.pub({ mode: "prepare_field_revision", riskPlanId: old.riskPlanId }); await x.approve(next);
  const child = await x.next(next); assert.equal(child.result.retirement.closedTargets.length, 2);
  await assert.rejects(x.f.h.run({ mode: "commit", mutationId: previousChild.mutationId, planHash: previousChild.planHash, confirmation: "确认执行" }), { code: "MONGODB_EXECUTION_ORIGINAL_PROTECTED" });
  assert.equal(x.f.h.state.rows.get(x.f.h.key("a")).urls[0].url, "alpha");
});

test("partial closure I/O failure can finish only the same approved field reservation", async t => {
  const x = await fixture(t, { field: true }), p = await x.prepare(); await x.approve(p);
  const set = x.f.h.files.set.bind(x.f.h.files); let fail = true;
  x.f.h.files.set = (key, value) => { const result = set(key, value); if (fail && key.endsWith("/managed-retirement.json")) { fail = false; throw Error("isolated failure after closure rename"); } return result; };
  await assert.rejects(x.next(p));
  assert.equal(x.f.h.files.has("/tmp/remote-debug-agent/mutations/" + p.mutationId + "/manifest.json"), false);
  const child = await x.next(p); assert.equal(child.mutationId, p.mutationId); assert.equal(child.planHash, p.planHash);
});
