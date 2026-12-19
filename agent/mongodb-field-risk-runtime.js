export const FIELD_RISK_RUNTIME_SCRIPT = String.raw`
function __fieldControlId(binding) { return "field-" + binding.reviewId.slice(0, 56); }
function __fieldTargets(binding) { return [{ mutationId: binding.mutationId, planHash: binding.planHash }].concat(binding.previousCandidates || []); }
async function __fieldRiskProposal(binding) {
  const old = __loadManifest();
  if (!["document", "transaction"].includes(old.kind) || old.request.database !== binding.database || old.fieldLineage || old.executionContinuation || ["committed", "rolled_back"].includes(old.status)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "immutable ordinary original required");
  const loaded = await __loadClient();
  try {
    const plans = [], differences = [];
    for (const item of old.kind === "transaction" ? old.beforeOperations : [{ request: old.request, before: old.before }]) {
      if (!item.before.length || !item.request.update) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "bounded updates required");
      const patches = item.before.map(d => __replacementEffect(item.request, d));
      if (patches.some(p => __hash(p) !== __hash(patches[0]))) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "different multi-document effects");
      const request = { ...item.request, update: patches[0] }, policy = __deriveFieldPolicy(request, item.before);
      if (!policy) __fail("MONGODB_FIELD_SCOPE_UNSUPPORTED", "effect or predicates require strict protection");
      const current = await __prepareDocumentRequest(request, loaded.client.db(request.database).collection(request.collection));
      if (!__fieldDocumentsMatch(item.before, current.before, policy)) __fail("MONGODB_EXECUTION_PREIMAGE_CHANGED", "target or required business fields changed");
      const collectionIdentity = await __importPreconditions(loaded.client, request);
      const originalIdentity = item.fieldProtection && item.fieldProtection.collectionIdentity || item.collectionIdentity || old.collectionIdentity;
      if (originalIdentity && __hash(originalIdentity) !== __hash(collectionIdentity) || (binding.previousUUIDs || []).some(p => p.identity && p.database === request.database && p.collection === request.collection && __hash(p.identity) !== __hash(collectionIdentity))) __fail("MONGODB_COLLECTION_IDENTITY_CHANGED", "original collection UUID changed");
      for (const doc of current.before) {
        const before = item.before.find(d => __hash(d._id) === __hash(doc._id)), fields = [];
        __replacementDiff(before, doc, "", fields);
        differences.push({ collection: request.collection, id: doc._id, ignoredUnrelatedDifferences: fields });
      }
      plans.push({ ...current, request, fieldProtection: { ...policy, collectionIdentity, source: __fieldSource() } });
    }
    const closedTargets = __fieldTargets(binding);
    const legacyControl = __readImportFile(binding.mutationId, "execution-continuation.json");
    if (legacyControl && (!legacyControl.binding || !(binding.previousReviewIds || []).includes(legacyControl.binding.reviewId) || !legacyControl.candidate || !closedTargets.some(t => t.mutationId === legacyControl.candidate.mutationId && t.planHash === legacyControl.candidate.planHash) || __planHash(legacyControl.candidate) !== legacyControl.candidate.planHash)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "unrecognized remote continuation lineage");
    const previousObservations = closedTargets.slice(1).map(target => {
      const m = __readImportFile(target.mutationId, "manifest.json");
      if (m && (m.planHash !== target.planHash || __planHash(m) !== m.planHash || ["committed", "rolled_back"].includes(m.status))) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "previous candidate terminal or changed");
      return { ...target, state: m ? m.status : "not_observed", absenceProvesNoDispatch: false };
    });
    if (legacyControl) previousObservations.unshift({ kind: "legacy_execution_control", reviewId: legacyControl.binding.reviewId, mutationId: legacyControl.candidate.mutationId, status: "observed", absenceProvesNoDispatch: false });
    const fieldLineage = { version: 1, source: __fieldSource(), binding, controlId: __fieldControlId(binding), closedTargets };
    const candidate = { schemaVersion: old.schemaVersion, mutationId: "retry-" + __importOrderedDigest({ fieldLineage }).slice(0, 56), operationId: old.operationId,
      kind: old.kind, request: old.kind === "transaction" ? { ...old.request, operations: plans.map(p => p.request) } : plans[0].request,
      before: old.kind === "transaction" ? [] : plans[0].before, beforeIndex: null, beforeOperations: old.kind === "transaction" ? plans : [],
      ...(old.kind === "document" ? { fieldProtection: plans[0].fieldProtection } : {}), fieldLineage,
      affectedCount: plans.reduce((n, p) => n + p.affectedCount, 0), affectedIds: plans.flatMap(p => p.affectedIds), changedFields: plans.flatMap(p => p.fieldProtection.writePaths) };
    candidate.planHash = __planHash(candidate);
    const proposal = { binding, candidate, originalRequest: old.request, originalStatus: old.status, differences, previousObservations,
      exactPreconditions: plans.map(p => ({ database: p.request.database, collection: p.request.collection, fieldProtection: p.fieldProtection, before: p.before })),
      missingEvidence: ["historical_outcomes_unknown", "old_helpers_may_commit_late"], source: { configPath: __configPath, driverPath: __driverPath, profile: __profileName, uriKey: __uriKey } };
    if (Buffer.byteLength(JSON.stringify(proposal)) > 512 * 1024) __fail("MONGODB_EXECUTION_REVIEW_TOO_LARGE", "bounded field review required");
    return proposal;
  } finally { await __cleanup(() => loaded.client.close()); }
}
function __fieldProposalSame(approved, current) {
  if (__hash(approved.binding) !== __hash(current.binding) || __hash(approved.source) !== __hash(current.source) || __importOrderedDigest(approved.originalRequest) !== __importOrderedDigest(current.originalRequest) || approved.originalStatus !== current.originalStatus) return false;
  if (approved.exactPreconditions.length !== current.exactPreconditions.length) return false;
  return approved.exactPreconditions.every((p, i) => {
    const c = current.exactPreconditions[i];
    return p.database === c.database && p.collection === c.collection && __hash(p.fieldProtection) === __hash(c.fieldProtection) && __fieldDocumentsMatch(p.before, c.before, p.fieldProtection);
  }) && __hash(approved.candidate.request) === __hash(current.candidate.request);
}
function __fieldReserved(binding, publish) {
  const control = __readImportFile(__fieldControlId(binding), "field-control.json");
  if (!control) return null;
  if (__readImportFile(control.candidate.mutationId, "managed-retirement.json")) __fail("MONGODB_EXECUTION_ORIGINAL_PROTECTED", "previous field candidate retired");
  if (__importOrderedDigest(control.binding) !== __importOrderedDigest(binding) || control.proposalDigest !== __request.proposalDigest || control.approvalAuditId !== __request.approvalAuditId || __planHash(control.candidate) !== control.candidate.planHash) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "exact field reservation required");
  const closure = control.candidate.fieldLineage.closedTargets.map(t => {
    const receipt = __readImportFile(t.mutationId, "managed-retirement.json");
    if (!receipt || receipt.version !== 1 || receipt.mutationId !== t.mutationId || receipt.scope !== "permanent_managed_dispatch" || receipt.historicalOutcome !== "unknown" || receipt.planHash !== t.planHash || ![binding.reviewId].concat(binding.previousReviewIds || []).includes(receipt.reviewId)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "retirement publication incomplete");
    return { mutationId: t.mutationId, receiptDigest: __importOrderedDigest(receipt) };
  });
  let child = __readImportFile(control.candidate.mutationId, "manifest.json");
  if (!child && publish) { __writeImportFile(control.candidate.mutationId, "manifest.json", control.candidate); child = control.candidate; }
  if (!child || child.planHash !== control.candidate.planHash || __planHash(child) !== child.planHash) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "exact field child required");
  return { ...__summary(child), managedOriginalClosed: true, reviewId: binding.reviewId, proposalDigest: control.proposalDigest, approvalAuditId: control.approvalAuditId,
    historicalOutcome: "unknown", retirement: { version: 1, reviewId: binding.reviewId, scope: "permanent_managed_original_and_candidates", closedTargets: closure } };
}
async function __observeFieldRisk() {
  const b = __request.binding, control = __readImportFile(__fieldControlId(b), "field-control.json"), p = __request.approvedProposal;
  if (!p || __importOrderedDigest(p) !== __request.proposalDigest || __hash(p.binding) !== __hash(b)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "exact snapshot required");
  const child = __readImportFile(p.candidate.mutationId, "manifest.json");
  let comparison = "observation_unavailable";
  try { const c = await __fieldRiskProposal(b); comparison = __fieldProposalSame(p, c) ? (__importOrderedDigest(c) === __importOrderedDigest(p) ? "exact_bytes" : "unrelated_values_changed") : "protected_fields_changed"; } catch (error) { if (error.code === "MONGODB_COLLECTION_IDENTITY_CHANGED") comparison = "collection_identity_changed"; else if (["MONGODB_EXECUTION_PREIMAGE_CHANGED", "MONGODB_MUTATION_TARGET_NOT_FOUND"].includes(error.code)) comparison = "protected_fields_changed"; }
  const closure = __fieldTargets(b).every(t => { const r = __readImportFile(t.mutationId, "managed-retirement.json"); return r && r.planHash === t.planHash; });
  return { readOnly: true, comparison, retirement: !control ? "not_observed" : closure && control.proposalDigest === __request.proposalDigest ? "exact_record_observed" : "conflict",
    child: !child ? "not_observed" : child.planHash === p.candidate.planHash && __planHash(child) === child.planHash ? "exact_plan_observed" : "conflict", mutationId: p.candidate.mutationId, planHash: p.candidate.planHash,
    expiresAt: b.expiresAt, expired: Date.now() >= b.expiresAt, historicalOutcome: "unknown", childStatus: child && child.status, absenceProvesNoDispatch: false };
}
async function __fieldRisk(consume, verify) {
  const b = __request.binding;
  if (consume) { const previous = __fieldReserved(b, !verify); if (previous) return previous; }
  if (verify) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "field retirement missing");
  const release = __importGlobalLock();
  try {
    if (consume) { const previous = __fieldReserved(b, true); if (previous) return previous; }
    if (Date.now() >= b.expiresAt) __fail("MONGODB_EXECUTION_REVIEW_EXPIRED", "new field approval expired");
    const current = await __fieldRiskProposal(b);
    if (!consume) return { proposal: current, proposalDigest: __importOrderedDigest(current) };
    const approved = __request.approvedProposal;
    if (!approved || __importOrderedDigest(approved) !== __request.proposalDigest || __planHash(approved.candidate) !== approved.candidate.planHash || !__fieldProposalSame(approved, current)) __fail("MONGODB_EXECUTION_SNAPSHOT_CHANGED", "protected field facts changed");
    const candidate = { ...approved.candidate, status: "planned", rollbackMode: "transactional", requiresConfirmation: true, riskLevel: "high", createdAt: new Date().toISOString(), rollbackExpiresAt: new Date(b.expiresAt).toISOString(), afterHashes: [], afterOperations: [] };
    if (__readImportFile(candidate.mutationId, "managed-retirement.json") || __readImportFile(candidate.mutationId, "manifest.json")) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "cannot adopt candidate");
    // Write closure before the durable child reservation. On interruption the
    // same review can finish; closure is never removed or forged as execution.
    for (const target of candidate.fieldLineage.closedTargets) {
      const existing = __readImportFile(target.mutationId, "managed-retirement.json");
      if (!existing) __writeImportFile(target.mutationId, "managed-retirement.json", { version: 1, mutationId: target.mutationId, planHash: target.planHash, reviewId: b.reviewId, approvalAuditId: __request.approvalAuditId, historicalOutcome: "unknown", scope: "permanent_managed_dispatch" });
      else if (existing.planHash !== target.planHash || ![b.reviewId].concat(b.previousReviewIds || []).includes(existing.reviewId)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "unrelated retirement");
    }
    __writeImportFile(__fieldControlId(b), "field-control.json", { binding: b, candidate, proposalDigest: __request.proposalDigest, approvalAuditId: __request.approvalAuditId });
    return __fieldReserved(b, true);
  } finally { release(); }
}
`;
