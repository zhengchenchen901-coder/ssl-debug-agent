import assert from "node:assert/strict";
import { importRiskFixture } from "./import-risk-fixture.js";
import { privacyRequest } from "../../privacy-service.js";
export async function documentExecutionRiskFixture(t, { transaction = false, legacy = true, dispatched = false, liveClock = false, replacement = false, field = false, harness, editOperation = r => r, editRow = r => r } = {}) {
  const f = importRiskFixture(t, { liveClock, harness });
  const operation = id => editOperation({ database: "test", collection: "members", operation: "updateOne", filter: { _id: id }, update: { $set: { value: field ? "two" : 2 } }, purpose: "isolated retry" });
  for (const id of ["a", "b"]) f.h.state.rows.set(f.h.key(id), editRow({ _id: id, value: field ? "one" : 1 }));
  const original = await f.h.run({ mode: "prepare", kind: transaction ? "transaction" : "document", ...(transaction
    ? { database: "test", operations: [operation("a"), operation("b")], purpose: "isolated transaction" }
    : operation("a")) });
  const request = { mutationId: original.mutationId, planHash: original.planHash, confirmation: "确认执行" };
  const intent = f.call("intent", { route: "/mongodb/mutations/execute", request, identity: { instanceId: f.instance.id, mutationId: original.mutationId, planHash: original.planHash } });
  if (legacy) {
    const scope = f.store.hash("scope", f.scope), old = f.store.get("operation", intent.id, f.auth.contextId, scope);
    delete old.executionProtocol; delete old.executionAttempt;
    f.store.put("operation", intent.id, f.auth.contextId, scope, old, Number.MAX_SAFE_INTEGER, true);
  }
  const execution = f.call("claim_execution", { id: intent.id, operationId: "isolated-original-execute", attempt: intent.executionAttempt });
  if (dispatched) { f.h.state.loseCommitReply = true; await assert.rejects(f.h.run({ mode: "commit", ...request, _businessExecution: execution })); }
  const dispatch = async (_id, route, body) => ({ ok: true, ...await f.h.run({ ...body, mode: route.endsWith("execution-review") ? "execution_risk_review" : route.endsWith("execution-observe") ? "execution_risk_observe" : route.endsWith("execution-verify") ? "execution_risk_verify" : "execution_risk_continue" }) });
  const requestOptions = { ...f.requestOptions, dispatch };
  const pub = input => privacyRequest(f.service, { action: "disposition", auth: f.auth, scope: f.scope, ...input }, requestOptions);
  const prepare = () => pub({ mode: field ? "prepare_field_replacement_risk" : replacement ? "prepare_document_replacement_risk" : "prepare_document_execution_risk", id: intent.id });
  const approve = p => f.human("human_execution_risk_approve", { riskPlanId: p.riskPlanId, instanceId: f.instance.id, reviewHash: p.reviewHash,
    confirmation: p.confirmation, actor: { username: "fixture-admin", sessionId: "fixture-native-verification", verifiedAt: f.now } });
  const next = p => pub({ mode: "continue_execution", riskPlanId: p.riskPlanId, reviewHash: p.reviewHash });
  return { requestOptions, f, original, batch: original, intent, execution, pub, prepare, approve, next, continue: next };
}
