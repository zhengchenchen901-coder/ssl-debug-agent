import test from "node:test";
import assert from "node:assert/strict";
import { documentExecutionRiskFixture as fixture } from "./helpers/document-execution-risk-fixture.js";

const observe = (x, p) => x.pub({ mode: "observe_execution", riskPlanId: p.riskPlanId });
test("observe is read only before and after retirement; snapshot order drift keeps exact approved child", async t => {
  const x = await fixture(t, { replacement: true, transaction: true }), p = await x.prepare(); await x.approve(p);
  const bytes = [...x.f.h.files], original = x.f.call("inspect_operation", { id: x.intent.id });
  const first = await observe(x, p); assert.equal(first.comparison, "exact_bytes"); assert.equal(first.retirement, "not_observed");
  assert.equal(first.child, "not_observed"); assert.equal(first.localState, "human_approved");
  assert.deepEqual([...x.f.h.files], bytes);
  for (const id of ["a", "b"]) x.f.h.state.rows.set(x.f.h.key(id), { value: 1, _id: id });
  assert.equal((await observe(x, p)).comparison, "serialization_only");
  const child = await x.next(p); assert.equal(child.mutationId, p.mutationId); assert.equal(child.planHash, p.planHash);
  const end = await observe(x, p); assert.equal(end.retirement, "exact_record_observed"); assert.equal(end.child, "exact_plan_observed");
  assert.deepEqual(x.f.call("inspect_operation", { id: x.intent.id }), original);
});

test("true current values and UUID changes refuse publication and retain approval/reservation", async t => {
  for (const change of ["value", "uuid"]) {
    const x = await fixture(t, { replacement: true }), p = await x.prepare(); const approved = await x.approve(p);
    if (change === "value") x.f.h.state.rows.get(x.f.h.key("a")).value = 9; else x.f.h.state.collectionUuid = "recreated";
    const o = await observe(x, p); assert.equal(o.comparison, change === "value" ? "current_values_changed" : "collection_identity_changed");
    await assert.rejects(x.next(p), { code: change === "uuid" ? "BUSINESS_EXECUTION_RISK_TARGET_CHANGED" : "BUSINESS_EXECUTION_RISK_SNAPSHOT_CHANGED" });
    const state = await x.pub({ mode: "inspect_execution_risk", riskPlanId: p.riskPlanId });
    assert.equal(state.state, "reserved"); assert.equal(state.approvalAuditId, approved.approvalAuditId); assert.equal(state.expiresAt, p.expiresAt);
    assert.equal((await observe(x, p)).retirement, "not_observed");
  }
});

test("expired local reservation can be observed but cannot publish a new remote child", async t => {
  const x = await fixture(t, { replacement: true }), p = await x.prepare(); await x.approve(p);
  x.f.call("execution_risk_reserve", { riskPlanId: p.riskPlanId, reviewHash: p.reviewHash });
  x.f.h.state.clock = p.expiresAt + 1;
  const o = await observe(x, p); assert.equal(o.expired, true); assert.equal(o.child, "not_observed");
  await assert.rejects(x.next(p), { code: "BUSINESS_EXECUTION_RISK_EXPIRED" });
  assert.equal((await observe(x, p)).retirement, "not_observed");
});

test("public observe cannot accept invented snapshots, confirmations or a different context", async t => {
  const x = await fixture(t, { replacement: true }), p = await x.prepare(); await x.approve(p);
  await assert.rejects(x.pub({ mode: "observe_execution", riskPlanId: p.riskPlanId, approvedProposal: {} }));
  await assert.rejects(x.pub({ mode: "observe_execution", riskPlanId: p.riskPlanId, scope: x.f.scope + "wrong" }));
});

test("expired durable remote reservation is observed without publishing its missing child", async t => {
  const x = await fixture(t, { replacement: true }), p = await x.prepare(); await x.approve(p);
  const dispatch = x.requestOptions.dispatch; let lose = true;
  x.requestOptions.dispatch = async (...args) => { const r = await dispatch(...args); if (lose) { lose = false; throw Error("isolated reply loss"); } return r; };
  await assert.rejects(x.next(p));
  const file = "/tmp/remote-debug-agent/mutations/" + p.mutationId + "/manifest.json";
  x.f.h.files.delete(file); x.f.h.state.clock = p.expiresAt + 1;
  const o = await observe(x, p); assert.equal(o.retirement, "exact_record_observed"); assert.equal(o.child, "not_observed");
  assert.equal(o.expired, true); assert.equal(x.f.h.files.has(file), false);
  const recovered = await x.next(p); assert.equal(recovered.mutationId, p.mutationId); assert.equal(recovered.planHash, p.planHash);
  assert.equal(recovered.expiresAt, p.expiresAt); assert.equal(recovered.result.rollbackExpiresAt, new Date(p.expiresAt).toISOString());
});
