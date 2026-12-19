// Fixed, Node 12 compatible remote protocol. Human acceptance never changes
// historical receipts. It reserves one child for the exact original effects.
export const EXECUTION_RISK_SCRIPT = String.raw`
function __ordinaryPreimagesMatch(original, current) {
  // Ordinary commits compare encoded values by document identity and canonical
  // object keys. Import request byte order is a different protocol contract.
  if (!Array.isArray(original) || !Array.isArray(current) || original.length !== current.length) return false;
  const expected = new Map(original.map(d => [__hash(d._id), __hash(d)]));
  return expected.size === original.length && new Set(current.map(d => __hash(d._id))).size === current.length &&
    current.every(d => expected.get(__hash(d._id)) === __hash(d));
}
function __replacementPath(doc, path) { return path.split(".").reduce((v, k) => v == null ? undefined : v[k], doc); }
function __replacementDiff(a, b, path, out) {
  if (__hash({ present: a !== undefined, value: a }) === __hash({ present: b !== undefined, value: b })) return;
  if (out.length >= 512) __fail("MONGODB_EXECUTION_REVIEW_TOO_LARGE", "bounded field differences required");
  const container = v => v && typeof v === "object" && !Object.keys(v).some(k => k[0] === "$" );
  if (container(a) && container(b) && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set(Object.keys(a).concat(Object.keys(b)))) { if (/[.$]/.test(k) || ["__proto__", "constructor", "prototype"].includes(k)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "unsafe replacement leaf"); __replacementDiff(a[k], b[k], path ? path + "." + k : k, out); }
  } else out.push({ path, originalPresent: a !== undefined, currentPresent: b !== undefined, original: a, current: b });
}
function __replacementEffect(request, original) {
  if (!["updateOne", "updateMany", "softDeleteOne"].includes(request.operation) || Object.keys(request.update).some(k => !["$set", "$unset"].includes(k)))
    __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "replacement supports fixed set/unset effects only");
  const update = {};
  for (const op of Object.keys(request.update)) for (const path of Object.keys(request.update[op])) {
    const before = __replacementPath(original, path), after = request.update[op][path];
    if (op === "$unset") { if (before && typeof before === "object") __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "container deletion not supported"); (update.$unset || (update.$unset = {}))[path] = after; continue; }
    const diff = []; __replacementDiff(before, after, path, diff);
    for (const d of diff) {
      // Narrow whole-container assignments to their original changed leaves.
      // Container additions/removals or array reshaping require separate review.
      if (!d.originalPresent || !d.currentPresent || d.original && typeof d.original === "object" || d.current && typeof d.current === "object")
        __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "structural effect cannot be safely narrowed");
      (update.$set || (update.$set = {}))[d.path] = d.current;
    }
  }
  if (!Object.keys(update).length) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "no original changed effect");
  return update;
}
async function __ordinaryExecutionRiskProposal(old, binding) {
  if (!["document", "transaction"].includes(old.kind) || old.executionContinuation || old.riskLineage ||
      old.request.database !== binding.database || old.mutationId !== binding.mutationId || old.planHash !== binding.planHash ||
      __planHash(old) !== binding.planHash || ["committed", "rolled_back"].includes(old.status) ||
      old.execution && __importOrderedDigest(old.execution) !== __importOrderedDigest(binding.execution))
    __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "exact ordinary unknown original required");
  if (Buffer.byteLength(JSON.stringify({ request: old.request, before: old.before, beforeOperations: old.beforeOperations })) > 128 * 1024)
    __fail("MONGODB_EXECUTION_REVIEW_TOO_LARGE", "bounded ordinary review required");
  const loaded = await __loadClient();
  try {
    const items = old.kind === "transaction" ? old.beforeOperations : [{ request: old.request, before: old.before }];
    const exactPreconditions = [], differences = [], replacementOperations = [];
    const replacing = binding.strategy === "retire_replace";
    for (const item of items) {
      const r = item.request;
      if (r.database !== binding.database) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "target mismatch");
      const collectionIdentity = await __importPreconditions(loaded.client, r);
      const originalIdentity = item.fieldProtection && item.fieldProtection.collectionIdentity || item.collectionIdentity || old.collectionIdentity;
      if (originalIdentity && __hash(originalIdentity) !== __hash(collectionIdentity)) __fail("MONGODB_COLLECTION_IDENTITY_CHANGED", "original UUID changed");
      const current = await __prepareDocumentRequest(r, loaded.client.db(r.database).collection(r.collection));
      if (replacing) {
        if (!item.before.length || !r.update) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "existing bounded update required");
        const originals = new Map(item.before.map(d => [__hash(d._id), d]));
        if (current.before.length !== item.before.length || current.before.some(d => !originals.has(__hash(d._id)))) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "target identity changed");
        let patch;
        for (const doc of current.before) {
          const original = originals.get(__hash(doc._id));
          for (const guard of Object.keys(r.filter || {})) if (guard !== "_id" && __hash({ present: __replacementPath(doc, guard) !== undefined, value: __replacementPath(doc, guard) }) !== __hash({ present: __replacementPath(original, guard) !== undefined, value: __replacementPath(original, guard) }))
            __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "business guard changed");
          const effect = __replacementEffect(r, original);
          if (patch && __hash(patch) !== __hash(effect)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "multi-document effects differ");
          patch = effect;
          const fields = []; __replacementDiff(original, doc, "", fields);
          const writes = Object.keys(effect.$set || {}).concat(Object.keys(effect.$unset || {}));
          for (const path of writes) {
            const parts = path.split(".");
            for (let n = 0; n < parts.length; n++) if (/^[0-9]+$/.test(parts[n])) {
              const parent = parts.slice(0, n).join("."), a = __replacementPath(original, parent), b = __replacementPath(doc, parent);
              if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || fields.some(d => (d.path === parent || d.path.startsWith(parent + ".")) && !writes.includes(d.path)))
                __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "array identity or non-effect content changed");
            }
          }
          differences.push({ database: r.database, collection: r.collection, id: doc._id, fields });
        }
        replacementOperations.push({ ...item, request: { ...r, update: patch }, before: current.before });
      }
      if (!replacing && !__ordinaryPreimagesMatch(item.before, current.before))
        __fail("MONGODB_EXECUTION_PREIMAGE_CHANGED", "current exact preimage differs from original immutable effect");
      exactPreconditions.push({ database: r.database, collection: r.collection, collectionIdentity, before: replacing ? current.before : item.before });
    }
    const continuation = { version: 1, reviewId: binding.reviewId, binding, historicalOutcome: "unknown", exactPreconditions, source: { configPath: __configPath, driverPath: __driverPath, profile: __profileName, uriKey: __uriKey } };
    const candidate = { schemaVersion: old.schemaVersion, mutationId: "retry-" + __importOrderedDigest({ continuation }).slice(0, 56),
      operationId: old.operationId, kind: old.kind, request: old.request, before: old.before, beforeIndex: old.beforeIndex,
      beforeOperations: old.beforeOperations, affectedCount: old.affectedCount, affectedIds: old.affectedIds,
      changedFields: old.changedFields, executionContinuation: continuation };
    if (replacing) {
      if (old.kind === "transaction") { candidate.beforeOperations = replacementOperations; candidate.request = { ...old.request, operations: replacementOperations.map(i => i.request) }; }
      else { candidate.request = replacementOperations[0].request; candidate.before = replacementOperations[0].before; }
    }
    if (Buffer.byteLength(JSON.stringify({ candidate, differences })) > 256 * 1024) __fail("MONGODB_EXECUTION_REVIEW_TOO_LARGE", "bounded replacement review required");
    candidate.planHash = __planHash(candidate);
    return { binding, candidate, originalStatus: old.status, exactPreconditions, ...(replacing ? { differences, originalRequest: old.request, originalEffectDigest: __importOrderedDigest(old.request) } : {}),
      missingEvidence: ["exact_historical_terminal_receipt", "legacy_in_flight_drain_not_proven", ...(!old.execution ? ["remote_execution_identity_unacknowledged"] : [])],
      source: { configPath: __configPath, driverPath: __driverPath, profile: __profileName, uriKey: __uriKey } };
  } finally { await __cleanup(() => loaded.client.close()); }
}
async function __executionRiskProposal(binding) {
  const old = __loadManifest();
  if (binding.kind === "ordinary") return await __ordinaryExecutionRiskProposal(old, binding);
  if (old.kind !== "import" || old.executionContinuation || old.request.database !== binding.database ||
      old.request.collection !== binding.collection || old.request.importId !== binding.importId ||
      old.mutationId !== binding.mutationId || old.planHash !== binding.planHash ||
      __importOrderedDigest(old.execution) !== __importOrderedDigest(binding.execution) ||
      ["planned", "committed", "rolled_back"].includes(old.status)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "exact unknown original execution required");
  __assertImportLive(old.request);
  const lineage = __readImportFile(old.mutationId, "import-lineage.json");
  if (!lineage || lineage.identity.riskPlanId !== binding.riskPlanId || lineage.identity.replacementImportId !== binding.importId ||
      !lineage.identity.replacementBatches.some(b => b.mutationId === old.mutationId && b.requestDigest === binding.batchRequestDigest))
    __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "existing unique replacement lineage required");
  const { operationId, ...orderedBatch } = old.request;
  if (__importOrderedDigest(orderedBatch) !== binding.batchRequestDigest) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "ordered batch changed");
  if (Buffer.byteLength(JSON.stringify(old.request.documents)) > 128 * 1024) __fail("MONGODB_EXECUTION_REVIEW_TOO_LARGE", "bounded human review supports at most 128 KiB of documents");
  const loaded = await __loadClient();
  try {
    const collectionIdentity = await __importPreconditions(loaded.client, old.request);
    // This is a current prerequisite check only, never proof of non-execution.
    const existing = await __findDocs(loaded.client.db(old.request.database).collection(old.request.collection),
      { _id: { $in: old.request.documents.map(d => d._id) } }, 1);
    if (existing.length) __fail("MONGODB_MUTATION_TARGET_EXISTS", "continuation cannot overwrite or adopt documents");
    const continuation = { version: 1, reviewId: binding.reviewId, binding, historicalOutcome: "unknown" };
    const candidate = { schemaVersion: old.schemaVersion, mutationId: "import-" + __importOrderedDigest({ continuation }),
      operationId: old.operationId, kind: "import", request: old.request, before: [], beforeIndex: null, beforeOperations: [],
      collectionIdentity, riskLineage: old.riskLineage || { originalImportId: lineage.identity.importId, riskPlanId: binding.riskPlanId,
        dispositionId: lineage.identity.dispositionId, originalRequestDigest: lineage.identity.originalRequestDigest,
        replacementRequestDigest: lineage.identity.replacementRequestDigest }, executionContinuation: continuation };
    candidate.planHash = __planHash(candidate);
    return { binding, originalStatus: old.status, originalCollectionIdentity: old.collectionIdentity || null,
      collectionIdentity, candidate,
      missingEvidence: ["exact_historical_terminal_receipt", "legacy_in_flight_drain_not_proven"],
      source: { configPath: __configPath, driverPath: __driverPath, profile: __profileName, uriKey: __uriKey } };
  } finally { await __cleanup(() => loaded.client.close()); }
}
function __executionRiskReserved(binding, consume, verify) {
  const previous = __readImportFile(binding.mutationId, "execution-continuation.json");
  if (!previous) return null;
  if (!consume || __importOrderedDigest(previous.binding) !== __importOrderedDigest(binding) ||
      previous.proposalDigest !== __request.proposalDigest || previous.approvalAuditId !== __request.approvalAuditId ||
      __planHash(previous.candidate) !== previous.candidate.planHash ||
      __importOrderedDigest(previous.candidate.executionContinuation.binding) !== __importOrderedDigest(binding))
    __fail("MONGODB_EXECUTION_CONTINUATION_RESERVED", "original already has one exact continuation");
  // Positive durable reservation is sufficient to finish publishing these same
  // bytes without acquiring or clearing a dead helper's locks. No business
  // execution occurs here, and missing reservation alone never permits replay.
  const child = __readImportFile(previous.candidate.mutationId, "manifest.json");
  if (child && (child.planHash !== previous.candidate.planHash || __planHash(child) !== child.planHash))
    __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "continuation plan changed");
  if (verify && !child) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "child publication missing");
  if (!child && __readImportFile(previous.candidate.mutationId, "managed-retirement.json")) __fail("MONGODB_EXECUTION_ORIGINAL_PROTECTED", "candidate retired");
  if (!child) __writeImportFile(previous.candidate.mutationId, "manifest.json", previous.candidate);
  return { reviewId: binding.reviewId, proposalDigest: previous.proposalDigest, approvalAuditId: previous.approvalAuditId,
    historicalOutcome: "unknown", managedOriginalClosed: true, retirement: previous.retirement, ...__summary(child || previous.candidate) };
}
function __approvedExecutionProposal() {
  const p = __request.approvedProposal;
  if (!p || __importOrderedDigest(p) !== __request.proposalDigest || __importOrderedDigest(p.binding) !== __importOrderedDigest(__request.binding) || __planHash(p.candidate) !== p.candidate.planHash)
    __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "exact protected approved snapshot required");
  return p;
}
function __executionComparison(current, approved) {
  if (__importOrderedDigest(current) === __importOrderedDigest(approved)) return "exact_bytes";
  if (__hash(current.source) !== __hash(approved.source)) return "source_changed";
  const a = current.exactPreconditions, b = approved.exactPreconditions;
  if (!a || !b || a.length !== b.length) return "original_facts_changed";
  for (let i = 0; i < a.length; i++) {
    if (a[i].database !== b[i].database || a[i].collection !== b[i].collection) return "original_facts_changed";
    if (__hash(a[i].collectionIdentity) !== __hash(b[i].collectionIdentity)) return "collection_identity_changed";
    if (!__ordinaryPreimagesMatch(b[i].before, a[i].before)) return "current_values_changed";
  }
  const c = JSON.parse(JSON.stringify(current)), expected = approved.candidate;
  // Derived IDs and hashes depend on JSON order. Never replace approved bytes.
  c.candidate.mutationId = expected.mutationId; c.candidate.planHash = expected.planHash;
  c.candidate.before = expected.before;
  if (c.candidate.beforeOperations.length !== expected.beforeOperations.length) return "original_facts_changed";
  c.candidate.beforeOperations.forEach((op, i) => { op.before = expected.beforeOperations[i].before; });
  c.exactPreconditions = approved.exactPreconditions;
  c.candidate.executionContinuation.exactPreconditions = approved.candidate.executionContinuation.exactPreconditions;
  // Differences are derived from the same immutable old manifest and the exact
  // typed current preimages checked above; their traversal order is not policy.
  c.differences = approved.differences;
  return __hash(c) === __hash(approved) ? "serialization_only" : "original_facts_changed";
}
async function __observeExecutionRisk() {
  const approved = __approvedExecutionProposal(), b = __request.binding;
  const control = __readImportFile(b.mutationId, "execution-continuation.json");
  const child = __readImportFile(approved.candidate.mutationId, "manifest.json");
  let comparison = "observation_unavailable", remoteCode;
  try { comparison = __executionComparison(await __executionRiskProposal(b), approved); }
  catch (e) { if (e.code === "MONGODB_COLLECTION_IDENTITY_CHANGED") { comparison = "collection_identity_changed"; remoteCode = e.code; } if (["MONGODB_EXECUTION_REVIEW_CONFLICT", "MONGODB_EXECUTION_PREIMAGE_CHANGED", "MONGODB_MUTATION_TARGET_NOT_FOUND", "MONGODB_COLLECTION_REQUIRED"].includes(e.code)) remoteCode = e.code; }
  const matching = !!control && !!control.retirement && control.retirement.originalMutationId === b.mutationId && control.retirement.childPlanHash === approved.candidate.planHash && control.retirement.approvalAuditId === __request.approvalAuditId && __importOrderedDigest(control.binding) === __importOrderedDigest(b) && control.proposalDigest === __request.proposalDigest && control.approvalAuditId === __request.approvalAuditId && control.candidate.planHash === approved.candidate.planHash && __planHash(control.candidate) === control.candidate.planHash;
  return { reviewId: b.reviewId, mutationId: approved.candidate.mutationId, planHash: approved.candidate.planHash,
    proposalDigest: __request.proposalDigest, comparison, remoteCode, expiresAt: b.expiresAt, expired: Date.now() >= b.expiresAt,
    retirement: !control ? "not_observed" : matching ? "exact_record_observed" : "conflict",
    child: !child ? "not_observed" : child.planHash === approved.candidate.planHash && __planHash(child) === child.planHash ? "exact_plan_observed" : "conflict",
    historicalOutcome: "unknown", absenceProvesNoDispatch: false, readOnly: true };
}
async function __executionRisk(consume) {
  const existing = __executionRiskReserved(__request.binding, consume);
  if (existing) return existing;
  const globalRelease = __importGlobalLock();
  let release;
  try {
    release = __acquireMutationLock(false);
    const binding = __request.binding;
    const recovered = __executionRiskReserved(binding, consume);
    if (recovered) return recovered;
    if (Date.now() >= binding.expiresAt) __fail("MONGODB_EXECUTION_REVIEW_EXPIRED", "review expired before reservation");
    let proposal = await __executionRiskProposal(binding), proposalDigest = __importOrderedDigest(proposal);
    if (consume && binding.strategy === "retire_replace" && __request.approvedProposal) {
      const approved = __approvedExecutionProposal(), comparison = __executionComparison(proposal, approved);
      if (!["exact_bytes", "serialization_only"].includes(comparison)) __fail("MONGODB_EXECUTION_SNAPSHOT_CHANGED", "approved execution facts changed");
      proposal = approved; proposalDigest = __request.proposalDigest;
    }
    if (!consume) return { proposal, proposalDigest };
    if (proposalDigest !== __request.proposalDigest) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "prerequisites or original facts changed; review again");
    const candidate = { ...proposal.candidate, status: "planned", rollbackMode: "transactional", riskLevel: "high", requiresConfirmation: true,
      createdAt: new Date().toISOString(), rollbackExpiresAt: new Date(binding.expiresAt).toISOString(),
      affectedCount: proposal.candidate.affectedCount || proposal.candidate.request.documents.length, affectedIds: proposal.candidate.affectedIds || [],
      changedFields: proposal.candidate.changedFields || [...new Set(proposal.candidate.request.documents.flatMap(d => Object.keys(d)))].slice(0, 20),
      afterHashes: [], afterOperations: [], afterIndex: null };
    if (__readImportFile(candidate.mutationId, "manifest.json")) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "cannot adopt an existing child");
    // Close new managed dispatches first, then publish the child. Old helpers
    // already in flight may still commit; the human explicitly accepts this.
    __writeImportFile(binding.mutationId, "execution-continuation.json", { version: 1, binding, proposalDigest,
      approvalAuditId: __request.approvalAuditId, historicalOutcome: "unknown", candidate, ...(binding.strategy === "retire_replace" ? { retirement: { version: 1, reviewId: binding.reviewId, originalMutationId: binding.mutationId, originalPlanHash: binding.planHash, childMutationId: candidate.mutationId, childPlanHash: candidate.planHash, approvalAuditId: __request.approvalAuditId, historicalOutcome: "unknown", scope: "permanent_managed_original_mutation", proposalDigest } } : {}) });
    __writeImportFile(candidate.mutationId, "manifest.json", candidate);
    return __executionRiskReserved(binding, true, true);
  } finally { if (release) release(); globalRelease(); }
}
`;
