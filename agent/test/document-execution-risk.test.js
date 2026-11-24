import test from "node:test";
import assert from "node:assert/strict";
import { documentExecutionRiskFixture as fixture } from "./helpers/document-execution-risk-fixture.js";

for (const transaction of [false, true]) test(`legacy ${transaction ? "transaction" : "document"}: key order is not value drift`, async t => {
  const x = await fixture(t, { transaction }), { f } = x;
  const file = "/tmp/remote-debug-agent/mutations/" + x.original.mutationId + "/manifest.json";
  const bytes = f.h.files.get(file);
  for (const id of ["a", "b"]) f.h.state.rows.set(f.h.key(id), { value: 1, _id: id });
  const p = await x.prepare(); assert.equal(p.state, "awaiting_human");
  await x.approve(p); assert.equal((await x.next(p)).state, "prepared");
  assert.equal(f.h.files.get(file), bytes); assert.equal(f.call("inspect_operation", { id: x.intent.id }).state, "uncertain");
});

test("real value drift stays protected and never creates a review", async t => {
  const x = await fixture(t, { transaction: true }), { f } = x;
  f.h.state.rows.set(f.h.key("b"), { _id: "b", value: 99 });
  await assert.rejects(x.prepare(), { code: "BUSINESS_EXECUTION_RISK_PREIMAGE_CHANGED" });
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM records WHERE kind='execution_risk'").get().n, 0);
  assert.equal(f.call("inspect_operation", { id: x.intent.id }).state, "uncertain");
});


for (const transaction of [false, true]) test(`ordinary ${transaction ? "transaction" : "document"}: planned legacy history, independent approval, unique child, commit and rollback`, async t => {
  const x = await fixture(t, { transaction }), p = await x.prepare(), { f } = x;
  assert.equal(p.kind, "document_execution"); assert.equal(p.originalStatus, "planned"); assert.equal(p.historicalOutcome, "unknown");
  await assert.rejects(x.next(p));
  await x.approve(p); await x.approve(p);
  const results = await Promise.allSettled([x.next(p), x.next(p)]);
  const child = results.find(r => r.status === "fulfilled").value;
  for (const r of results) if (r.status === "rejected") assert.equal(r.reason.code, "BUSINESS_EXECUTION_RISK_REMOTE_BUSY");
  const repeated = await x.next(p);
  assert.equal(child.mutationId, repeated.mutationId); assert.equal(child.planHash, repeated.planHash);
  f.reopen(); assert.equal((await x.next(p)).mutationId, child.mutationId);
  assert.equal(f.h.state.rows.get(f.h.key("a")).value, 1);
  assert.throws(() => f.call("intent", { route: "/mongodb/mutations/execute", request: { mutationId: x.original.mutationId, planHash: x.original.planHash }, identity: { instanceId: f.instance.id } }));
  const run = async mode => {
    const confirmation = mode === "commit" ? "确认执行" : "确认回滚", request = { mutationId: child.mutationId, planHash: child.planHash, confirmation };
    const intent = f.call("intent", { route: mode === "commit" ? "/mongodb/mutations/execute" : "/mongodb/mutations/rollback", request, identity: { instanceId: f.instance.id, ...request } });
    const execution = f.call("claim_execution", { id: intent.id, operationId: "child-" + mode, attempt: intent.executionAttempt });
    const result = await f.h.run({ mode, ...request, _businessExecution: execution });
    assert.equal(f.call("reconcile", { id: intent.id, result: { ok: true, entries: [result] } }).state, "complete");
    return result;
  };
  assert.equal((await run("commit")).status, "committed"); assert.equal(f.h.state.rows.get(f.h.key("a")).value, 2);
  assert.equal((await run("rollback")).status, "rolled_back"); assert.equal(f.h.state.rows.get(f.h.key("a")).value, 1);
  assert.equal(f.call("inspect_operation", { id: x.intent.id }).state, "uncertain");
});

test("committed write with lost reply is never treated as absent or replayed", async t => {
  const x = await fixture(t, { dispatched: true });
  assert.equal(x.f.h.state.rows.get(x.f.h.key("a")).value, 2);
  await assert.rejects(x.prepare(), { code: "BUSINESS_EXECUTION_RISK_PREIMAGE_CHANGED" });
});

test("expiry, changed preimage/UUID, forged approval and wrong context fail closed", async t => {
  const x = await fixture(t), p = await x.prepare(), { f } = x;
  await assert.rejects(x.pub({ mode: "continue_execution", riskPlanId: p.riskPlanId, reviewHash: p.reviewHash, actor: { username: "forged" } }));
  assert.throws(() => f.call("execution_risk_inspect", { riskPlanId: p.riskPlanId, scope: f.scope + "wrong" }));
  await x.approve(p); f.h.state.collectionUuid = "changed";
  await assert.rejects(x.next(p), { code: "BUSINESS_EXECUTION_RISK_REMOTE_CONFLICT" });
  f.advance(900001); await assert.rejects(x.approve(p));
});

test("late original result closes child admission and preserves the historical unknown", async t => {
  const x = await fixture(t), p = await x.prepare(), { f } = x;
  await x.approve(p); const child = await x.next(p), old = f.call("inspect_operation", { id: x.intent.id });
  f.call("reconcile", { id: x.intent.id, result: { ok: true, entries: [{ mutationId: x.original.mutationId,
    planHash: x.original.planHash, execution: x.execution, status: "committed" }] } });
  assert.deepEqual(f.call("inspect_operation", { id: x.intent.id }), old);
  await assert.rejects(x.next(p), { code: "BUSINESS_EXECUTION_RISK_STALE" });
  assert.throws(() => f.call("intent", { route: "/mongodb/mutations/execute", request: child.result, identity: { instanceId: f.instance.id } }));
});

test("current preimage or UUID drift after preparation cannot execute the child", async t => {
  const x = await fixture(t), p = await x.prepare(), { f } = x;
  await x.approve(p); const child = await x.next(p);
  f.h.state.collectionUuid = "recreated-collection";
  const request = { mutationId: child.mutationId, planHash: child.planHash, confirmation: "确认执行" };
  const intent = f.call("intent", { route: "/mongodb/mutations/execute", request, identity: { instanceId: f.instance.id, ...request } });
  const execution = f.call("claim_execution", { id: intent.id, operationId: "uuid-drift", attempt: intent.executionAttempt });
  await assert.rejects(f.h.run({ mode: "commit", ...request, _businessExecution: execution }), { code: "MONGODB_COLLECTION_IDENTITY_CHANGED" });
  assert.equal(f.h.state.rows.get(f.h.key("a")).value, 1);
});

test("lost continuation reply recovers only its durable child; expired approval cannot create one", async t => {
  const x = await fixture(t), p = await x.prepare(); await x.approve(p);
  const dispatch = x.requestOptions.dispatch; let lose = true;
  x.requestOptions.dispatch = async (...args) => {
    const result = await dispatch(...args);
    if (lose) { lose = false; throw Error("isolated lost reply after remote reservation"); }
    return result;
  };
  await assert.rejects(x.next(p)); x.f.reopen();
  const child = await x.next(p); assert.equal(child.mutationId, p.mutationId); assert.equal(child.planHash, p.planHash);
  assert.equal(x.f.h.state.rows.get(x.f.h.key("a")).value, 1);
  const y = await fixture(t), q = await y.prepare(); await y.approve(q); y.f.advance(900001);
  await assert.rejects(y.next(q), { code: "BUSINESS_EXECUTION_RISK_EXPIRED" });
});
