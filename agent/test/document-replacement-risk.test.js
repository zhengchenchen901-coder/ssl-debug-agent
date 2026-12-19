import test from "node:test";
import assert from "node:assert/strict";
import { documentExecutionRiskFixture as fixture } from "./helpers/document-execution-risk-fixture.js";

test("container assignment narrows to original changed leaves and preserves unrelated current fields", async t => {
  const x = await fixture(t, { replacement: true,
    editRow: r => ({ ...r, value: { main: "alpha", other: "historical" } }),
    editOperation: r => ({ ...r, update: { $set: { value: { main: "koun", other: "historical" } } } }) });
  x.f.h.state.rows.get(x.f.h.key("a")).value.other = "current";
  const p = await x.prepare(); await x.approve(p); const child = await x.next(p);
  const manifest = JSON.parse(x.f.h.files.get("/tmp/remote-debug-agent/mutations/" + child.mutationId + "/manifest.json"));
  assert.deepEqual(manifest.request.update, { $set: { "value.main": "koun" } });
  assert.equal(manifest.before[0].value.other, "current");
  assert.equal(x.f.call("inspect_operation", { id: x.intent.id }).state, "uncertain");
});

test("changed business guards and removed targets are refused", async t => {
  const x = await fixture(t, { replacement: true, editRow: r => ({ ...r, guard: "original" }),
    editOperation: r => ({ ...r, filter: { ...r.filter, guard: "original" } }) });
  x.f.h.state.rows.get(x.f.h.key("a")).guard = "changed";
  await assert.rejects(x.prepare(), { code: "BUSINESS_EXECUTION_RISK_REMOTE_CONFLICT" });
  const y = await fixture(t, { replacement: true }); y.f.h.state.rows.delete(y.f.h.key("a"));
  await assert.rejects(y.prepare(), { code: "BUSINESS_EXECUTION_RISK_TARGET_CHANGED" });
});

test("late original commit closes child; unknown child cannot replace again", async t => {
  const x = await fixture(t, { replacement: true }), p = await x.prepare(); await x.approve(p); const child = await x.next(p), { f } = x;
  const request = { mutationId: child.mutationId, planHash: child.planHash, confirmation: "确认执行" };
  const intent = f.call("intent", { route: "/mongodb/mutations/execute", request, identity: { instanceId: f.instance.id, ...request } });
  f.call("claim_execution", { id: intent.id, operationId: "unknown-child", attempt: intent.executionAttempt });
  await assert.rejects(x.pub({ mode: "prepare_document_replacement_risk", id: intent.id }));
  f.call("reconcile", { id: x.intent.id, result: { ok: true, entries: [{ mutationId: x.original.mutationId, planHash: x.original.planHash, execution: x.execution, status: "committed" }] } });
  await assert.rejects(x.next(p), { code: "BUSINESS_EXECUTION_RISK_STALE" });
  assert.equal(f.call("inspect_operation", { id: x.intent.id }).state, "uncertain");
});

test("real drift: independent retirement, exact original effects, durable readback, commit and rollback", async t => {
  const x = await fixture(t, { transaction: true, replacement: true }), { f } = x;
  for (const id of ["a", "b"]) f.h.state.rows.set(f.h.key(id), { _id: id, value: 7, unrelated: "retain" });
  const p = await x.prepare(); assert.equal(p.strategy, "retire_replace");
  const human = await f.human("human_execution_risk_view", { instanceId: f.instance.id, riskPlanId: p.riskPlanId });
  assert.ok(human.fieldDifferences[0].fields.some(d => d.path === "value"));
  await assert.rejects(x.next(p)); await x.approve(p);
  const child = await x.next(p); assert.equal(child.result.retirement.originalMutationId, x.original.mutationId);
  assert.equal(child.result.retirement.childPlanHash, child.planHash);
  assert.equal((await x.next(p)).mutationId, child.mutationId);
  f.reopen(); assert.equal((await x.next(p)).mutationId, child.mutationId);
  const run = async mode => {
    const request = { mutationId: child.mutationId, planHash: child.planHash, confirmation: mode === "commit" ? "确认执行" : "确认回滚" };
    const intent = f.call("intent", { route: "/mongodb/mutations/" + (mode === "commit" ? "execute" : "rollback"), request, identity: { instanceId: f.instance.id, ...request } });
    const execution = f.call("claim_execution", { id: intent.id, operationId: "replacement-" + mode, attempt: intent.executionAttempt });
    return f.h.run({ mode, ...request, _businessExecution: execution });
  };
  await run("commit"); assert.equal(f.h.state.rows.get(f.h.key("a")).value, 2);
  assert.equal(f.h.state.rows.get(f.h.key("a")).unrelated, "retain");
  await run("rollback"); assert.equal(f.h.state.rows.get(f.h.key("a")).value, 7);
  assert.equal(f.call("inspect_operation", { id: x.intent.id }).state, "uncertain");
});

test("replacement rejects caller proposals, new targets, changed guards and stale current values", async t => {
  const x = await fixture(t, { transaction: true, replacement: true }), { f } = x;
  await assert.rejects(x.pub({ mode: "prepare_document_replacement_risk", id: x.intent.id, replacementRequest: { update: { $set: { extra: 1 } } } }));
  const p = await x.prepare(); await x.approve(p);
  f.h.state.rows.get(f.h.key("a")).extra = "changed after review";
  await assert.rejects(x.next(p), { code: "BUSINESS_EXECUTION_RISK_SNAPSHOT_CHANGED" });
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM records WHERE kind='execution_risk_gate'").get().n, 2);
});

test("replacement lost reply recovers one retirement; expiry cannot reserve a fresh child", async t => {
  const x = await fixture(t, { replacement: true }), p = await x.prepare(); await x.approve(p);
  const dispatch = x.requestOptions.dispatch; let lose = true;
  x.requestOptions.dispatch = async (...args) => { const r = await dispatch(...args); if (lose) { lose = false; throw Error("isolated lost reply"); } return r; };
  await assert.rejects(x.next(p)); x.f.reopen(); assert.equal((await x.next(p)).mutationId, p.mutationId);
  const y = await fixture(t, { replacement: true }), q = await y.prepare(); await y.approve(q); y.f.advance(900001);
  await assert.rejects(y.next(q), { code: "BUSINESS_EXECUTION_RISK_EXPIRED" });
});

test("concurrent consumers have one retirement; repeated approval does not change audit", async t => {
  const x = await fixture(t, { replacement: true }), p = await x.prepare();
  const a = await x.approve(p), b = await x.approve(p); assert.equal(a.approvalAuditId, b.approvalAuditId);
  const task = x.f.store.get("task", x.f.store.hash("task", x.f.auth.contextId, x.f.scope, "operation:" + x.intent.id), x.f.auth.contextId, x.f.store.hash("scope", x.f.scope));
  assert.equal(task.active, false); assert.equal(task.status, "retired_unknown");
  const results = await Promise.allSettled([x.next(p), x.next(p)]);
  for (const r of results) if (r.status === "fulfilled") assert.equal(r.value.mutationId, p.mutationId);
  assert.equal((await x.next(p)).mutationId, p.mutationId);
});

test("Manager refuses mismatched retirement readback and blocks child admission", async t => {
  const x = await fixture(t, { replacement: true }), p = await x.prepare(); await x.approve(p);
  const dispatch = x.requestOptions.dispatch;
  x.requestOptions.dispatch = async (...args) => { const r = await dispatch(...args); if (args[1].endsWith("execution-verify")) r.retirement.childPlanHash = "0".repeat(64); return r; };
  await assert.rejects(x.next(p), { code: "BUSINESS_EXECUTION_RISK_REMOTE_CONFLICT" });
  assert.throws(() => x.f.call("intent", { route: "/mongodb/mutations/execute", request: { mutationId: p.mutationId, planHash: p.planHash }, identity: { instanceId: x.f.instance.id } }));
});

test("array retargeting cannot hide inside a whole-container original update", async t => {
  const x = await fixture(t, { replacement: true,
    editRow: r => ({ ...r, links: [{ type: "MAIN", url: "alpha" }, { type: "OTHER", url: "same" }] }),
    editOperation: r => ({ ...r, update: { $set: { links: [{ type: "MAIN", url: "koun" }, { type: "OTHER", url: "same" }] } } }) });
  x.f.h.state.rows.get(x.f.h.key("a")).links.reverse();
  await assert.rejects(x.prepare(), { code: "BUSINESS_EXECUTION_RISK_REMOTE_CONFLICT" });
});
