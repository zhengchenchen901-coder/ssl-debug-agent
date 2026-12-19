import { importReviewDiagnostic } from "./review-diagnostic.js";
import { randomUUID } from "node:crypto";
import { prepareRequestDigest } from "./prepare-protocol.js";
import { attachWindowsContext } from "./windows-business-context.js";
import { attachPosixContext } from "./posix-business-context.js";
import { selectContext, contextFailure } from "./business-context.js";

function failure(code = "BUSINESS_STORAGE_UNAVAILABLE", intentId) {
  const messages = {
    BUSINESS_FIELD_SCOPE_UNSUPPORTED: "Original predicates, effects or BSON identities cannot be safely field-scoped. Strict protection remains; no new plan was created.",
    BUSINESS_EXECUTION_RISK_SNAPSHOT_CHANGED: "Current execution facts differ from the approved snapshot. Use observe_execution on the same riskPlanId; no identity or expiry was changed.",
    BUSINESS_EXECUTION_RISK_PREIMAGE_CHANGED: "Current documents differ from the original immutable preimages. No risk plan or business retry was authorized; original outcome remains unknown.",
    BUSINESS_EXECUTION_RISK_REMOTE_CONFLICT: "Original remote execution facts or reviewed prerequisites changed. Inspect the same protected intent; no business retry was authorized.",
    BUSINESS_EXECUTION_RISK_REVIEW_TOO_LARGE: "The exact execution review exceeds the bounded review size. No business retry was authorized.",
    BUSINESS_EXECUTION_RISK_TARGET_CHANGED: "Execution review target prerequisites changed. No business retry was authorized.",
    BUSINESS_EXECUTION_RISK_REMOTE_BUSY: "The remote journal is busy. No lock was cleared and no business retry was authorized.",
  };
  return Object.assign(new Error(messages[code] || "Protected local state requires recovery or reconciliation. No uncertain write was replayed."), { code, retriable: false, intentId });
}
function refsIn(value, found = new Set()) {
  if (typeof value === "string" && /^rda_ref_v1_[a-f0-9]{48}$/.test(value)) found.add(value);
  else if (value && typeof value === "object") for (const child of Object.values(value)) refsIn(child, found);
  return [...found];
}
function replace(value, aliases) {
  if (typeof value === "string") return aliases[value] || value;
  if (Array.isArray(value)) return value.map((child) => replace(child, aliases));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child, aliases)]));
  return value;
}
function taskIdentities(value, found = new Map()) {
  if (Array.isArray(value)) { for (const child of value) taskIdentities(child, found); }
  else if (value && typeof value === "object") {
    for (const field of ["jobId", "mutationId", "importId"]) if (typeof value[field] === "string") found.set(value[field], {
      id: value[field], status: value.status || "active", planHash: value.planHash,
      expires: Date.parse(value.rollbackExpiresAt || value.expiresAt || "") || undefined,
    });
    for (const [key, child] of Object.entries(value)) if (!["data", "differences", "sampleIds"].includes(key)) taskIdentities(child, found);
  }
  return [...found.values()];
}

export function createBusinessStorage({ privacy, guard, fetchJson }) {
  let attached, attaching, serial = Promise.resolve(), published = 0;
  async function rpc(settings, input, signal) {
    try {
      const { response, parsed } = await fetchJson(settings, "/api/private/business-storage", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
        timeoutMs: ["dispatch_prepare", "recover_operation", "resolve_import"].includes(input.action)
          ? Math.max(1, Math.min(605000, (input.deadlineAt || Date.now() + 120000) - Date.now() + 5000)) : 25000, signal,
      });
      if (!response.ok || parsed.ok !== true || !parsed.result) throw Object.assign(failure(parsed.error?.code?.startsWith("BUSINESS_") ? parsed.error.code : undefined), { inputDiagnostic: importReviewDiagnostic(parsed.error?.inputDiagnostic) });
      return parsed.result;
    } catch (error) { throw Object.assign(failure(error.code?.startsWith("BUSINESS_") ? error.code : undefined), { inputDiagnostic: importReviewDiagnostic(error.inputDiagnostic) }); }
  }
  async function attach(settings) {
    const origin = new URL(settings.agentUrl).origin;
    const selection = selectContext(settings);
    const selectionKey = JSON.stringify([origin, selection.filename, selection.existingOnly]);
    if (attached) { if (attached.selectionKey !== selectionKey) throw contextFailure("BUSINESS_CONTEXT_CHANGED"); return; }
    if (attaching) { await attaching; return attach(settings); }
    attaching = (async () => {
      if (process.platform === "win32") {
        const auth = await attachWindowsContext(settings, origin, () => rpc(settings, { action: "create" }));
        guard.remember(auth.capability);
        await rpc(settings, { action: "attach", auth });
        attached = { origin, auth, selectionKey }; privacy.attach(auth.contextId);
        return;
      }
      const auth = await attachPosixContext(settings, origin, () => rpc(settings, { action: "create" }));
      guard.remember(auth.capability);
      await rpc(settings, { action: "attach", auth });
      attached = { origin, auth, selectionKey }; privacy.attach(auth.contextId);
    })().catch((error) => {
      attaching = undefined;
      if (error.code === "BUSINESS_CONTEXT_DENIED") throw contextFailure(error.code);
      throw error;
    });
    return attaching;
  }
  async function call(settings, input, signal) {
    await attach(settings);
    return rpc(settings, { ...input, auth: attached.auth }, signal);
  }
  return {
    // Cache changes and the final guard are serialized per MCP process. Other
    // MCP processes still deduplicate concurrently in the Manager transaction.
    async lock(signal) {
      let release, cancel;
      const next = new Promise((r) => { release = r; }), previous = serial; serial = next;
      try {
        const aborted = new Promise((_, reject) => { cancel = () => reject(signal.reason || failure()); signal?.addEventListener("abort", cancel, { once: true }); if (signal?.aborted) cancel(); });
        await Promise.race([previous, aborted]); return release;
      } catch (error) { previous.then(release); throw error; }
      finally { signal?.removeEventListener("abort", cancel); }
    },
    async prepare(settings, input, scope, signal) {
      await attach(settings);
      const refs = refsIn(input);
      if (refs.length) {
        if (!scope) throw failure("BUSINESS_REFERENCE_INVALID");
        const restored = await call(settings, { action: "resolve", scope, refs }, signal);
        privacy.hydrate(restored.records);
      }
      return refs;
    },
    async intent(settings, route, payload, scope, refs = [], signal) {
      if (!scope || ["/mongodb/query", "/mongodb/bulk/job", "/mongodb/bulk/jobs", "/mongodb/mutations/list"].includes(route)) return;
      // Make input mappings durable before a remote plan/job can refer to them.
      const checkpoint = await call(settings, { action: "commit", scope, records: privacy.pending().filter((record) => record.scope === scope), refs, tasks: taskIdentities(payload) }, signal);
      privacy.acknowledge(checkpoint.aliases);
      refs = [...new Set([...refs, ...Object.values(checkpoint.aliases)])];
      const { operationId, deadlineAt, timeoutMs, ...request } = guard.sanitize(payload).value;
      const identity = Object.fromEntries(["instanceId", "jobId", "importId", ...(route === "/mongodb/imports/prepare" ? ["database", "collection"] : []), "mutationId", "planHash", "chunkIndex"].filter((field) => request[field] !== undefined).map((field) => [field, request[field]]));
      // pause/resume are explicitly requested state transitions. A completed
      // pause must not suppress a later pause after an intervening resume.
      const intent = await call(settings, { action: "intent", route, request, identity, scope, refs,
        ...(["/mongodb/mutations/prepare", "/mongodb/bulk/prepare", "/mongodb/imports/prepare"].includes(route) ? { dispatchDigest: prepareRequestDigest(payload) } : {}),
        renew: route === "/mongodb/bulk/control" }, signal);
      if (intent.state === "uncertain") {
        if (intent.prepare || intent.bulkPrepare || intent.importPrepare) {
          const recovered = await call(settings, { action: "recover_operation", mode: "reconcile", scope, id: intent.id }, signal);
          if (["prepared", "complete"].includes(recovered.state)) return { id: intent.id, state: recovered.state, result: recovered.result };
          throw failure("BUSINESS_OPERATION_RECONCILIATION_REQUIRED", intent.id);
        }
        try {
          // The Manager obtains exact evidence; bounded listings can omit an old
          // journal and cannot repair a post-command verification failure.
          const reconciled = await call(settings, { action: "recover_operation", mode: "reconcile", scope, id: intent.id }, signal);
          if (reconciled.state === "complete") return { id: intent.id, ...reconciled };
        } catch { /* Remain uncertain and pinned. */ }
        throw failure("BUSINESS_OPERATION_RECONCILIATION_REQUIRED", intent.id);
      }
      return intent;
    },
    async bindExecution(settings, intent, scope, operation) {
      try {
        return await call(settings, { action: "claim_execution", id: intent.id, scope, operationId: operation.operationId, attempt: intent.executionAttempt }, operation.signal);
      } catch (error) { error.intentId = intent.id; throw error; }
    },
    async dispatchPrepare(settings, intent, scope, request, operation) {
      try {
        return await call(settings, { action: "dispatch_prepare", id: intent.id, attempt: (intent.prepare || intent.bulkPrepare || intent.importPrepare).attempt,
          scope, request, operationId: operation.operationId, deadlineAt: operation.deadlineAt, timeoutMs: request.timeoutMs }, operation.signal);
      } catch (error) { error.intentId = intent.id; throw error; }
    },
    async recover(settings, input, scope, operation) {
      return call(settings, { action: "recover_operation", id: input.intentId, mode: input.mode || "inspect", scope,
        ...(input.originalRequest !== undefined ? { originalRequest: input.originalRequest } : {}),
        operationId: operation.operationId, deadlineAt: operation.deadlineAt, timeoutMs: input.timeoutMs }, operation.signal);
    },
    async resolveImport(settings, input, scope, operation) {
      return call(settings, { action: "resolve_import", scope,
        originalOperationId: input.originalOperationId, importId: input.importId, requestDigest: input.requestDigest,
        operationId: operation.operationId, deadlineAt: operation.deadlineAt, timeoutMs: input.timeoutMs }, operation.signal);
    },
    async disposition(settings, input, scope, operation) {
      const { instanceId, database, intentId, ...fields } = input;
      return call(settings, { action: "disposition", ...fields, ...(intentId ? { id: intentId } : {}), scope,
        operationId: operation.operationId, deadlineAt: operation.deadlineAt }, operation.signal);
    },
    async outcome(settings, intent, scope, result, signal) {
      if (intent) await call(settings, { action: "outcome", scope, id: intent.id, result: guard.sanitize(result).value }, signal);
    },
    async finish(settings, result, context = {}, input, intent, usedRefs = []) {
      const payload = JSON.parse(result.content[0].text);
      const records = privacy.pending();
      const scope = context.scope || records[0]?.scope;
      if (!scope) { if (records.length) throw failure(); return result; }
      const tasks = taskIdentities(payload);
      for (const task of taskIdentities(input)) if (!tasks.some((item) => item.id === task.id)) tasks.push(task);
      // Keep an intent's pins until its output and real task links commit. The
      // synthetic association can then expire under the rollback retention.
      if (intent) tasks.push({ id: "operation:" + intent.id, status: "completed" });
      const committed = await call(settings, { action: "commit", scope, records, refs: [...new Set([...refsIn(payload), ...usedRefs])], tasks, output: payload, deliveryId: randomUUID() });
      privacy.acknowledge(committed.aliases);
      const value = replace(payload, committed.aliases);
      context.deliveryId = committed.deliveryId;
      return { ...result, content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
    },
    async published(settings, context) {
      if (!context?.deliveryId) return;
      try {
        await call(settings, { action: "delivered", scope: context.scope, id: context.deliveryId });
        if (++published % 16 === 0) await call(settings, { action: "cleanup", limit: 100 });
      } catch { /* Prepared delivery stays recoverable; stdout is already sent. */ }
    },
  };
}
