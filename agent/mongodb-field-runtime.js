// Fixed Node 12 helper. Policies are derived from immutable requests, never
// supplied by a caller as an alternative set of guards.
export const FIELD_RUNTIME_SCRIPT = String.raw`
function __fieldSource() { return { configPath: __configPath, driverPath: __driverPath, profile: __profileName, uriKey: __uriKey }; }
function __fieldValue(doc, path) {
  let value = doc;
  for (const key of path.split(".")) {
    if (value == null || !Object.prototype.hasOwnProperty.call(value, key)) return { present: false };
    value = value[key];
  }
  return { present: true, value };
}
function __fieldAtom(v) {
  if (v === null || typeof v !== "object") return true;
  if (Array.isArray(v) || Object.keys(v).length !== 1) return false;
  const tag = Object.keys(v)[0], value = v[tag];
  if (tag === "$oid") return typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value);
  if (["$numberLong", "$numberInt", "$numberDouble", "$numberDecimal"].includes(tag)) return typeof value === "string";
  if (tag === "$date") return typeof value === "string" || value && Object.keys(value).length === 1 && typeof value.$numberLong === "string";
  if (tag === "$binary") return value && Object.keys(value).length === 2 && typeof value.base64 === "string" && typeof value.subType === "string";
  return false;
}
function __deriveFieldPolicy(request, documents) {
  if (!["updateOne", "updateMany", "softDeleteOne"].includes(request.operation) || !request.update || !documents.length) return null;
  const writePaths = [], guardPaths = new Set(["_id"]), arrays = new Set();
  for (const op of Object.keys(request.update)) {
    if (!["$set", "$unset"].includes(op)) return null;
    for (const path of Object.keys(request.update[op])) {
      if (path === "_id" || path.startsWith("_id.") || op === "$set" && (!__fieldAtom(request.update[op][path]) || typeof request.update[op][path] === "number")) return null;
      if (documents.some(d => { const v = __fieldValue(d, path); return v.present && !__fieldAtom(v.value); })) return null;
      writePaths.push(path);
    }
  }
  if (!writePaths.length || writePaths.some((p, i) => writePaths.some((q, j) => i !== j && (p === q || p.startsWith(q + "."))))) return null;
  for (const path of Object.keys(request.filter)) {
    const v = request.filter[path];
    if (path === "_id" && v && typeof v === "object" && Array.isArray(v.$in)) continue;
    if (!__fieldAtom(v)) return null;
    guardPaths.add(path);
  }
  // Group ownership is a mandatory business guard when present, even if the
  // historical request omitted it. It cannot silently change during revision.
  if (documents.some(d => Object.prototype.hasOwnProperty.call(d, "belonged_group"))) guardPaths.add("belonged_group");
  for (const path of writePaths) {
    const parts = path.split(".");
    for (let n = 0; n < parts.length; n++) if (/^[0-9]+$/.test(parts[n])) arrays.add(parts.slice(0, n).join("."));
  }
  // Legacy drivers promote BSON numeric widths into JS numbers. Without an
  // authoritative BSON type snapshot these protected values stay strict.
  const slots = [];
  for (const path of arrays) {
    const indices = [...new Set(writePaths.flatMap(p => { const prefix = path + "."; if (!p.startsWith(prefix)) return []; const n = p.slice(prefix.length).split(".")[0]; return /^[0-9]+$/.test(n) ? [Number(n)] : []; }))];
    for (const index of indices) {
      let identityKeys;
      for (const doc of documents) {
        const a = __fieldValue(doc, path).value, item = Array.isArray(a) && a[index];
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const keys = item._id !== undefined ? ["_id"] : item.id !== undefined ? ["id"] : item.type !== undefined ? ["type", "source"] : null;
        if (!keys || identityKeys && __hash(keys) !== __hash(identityKeys)) return null;
        identityKeys = keys;
        const identity = v => __hash(keys.map(k => __fieldValue(v, k)));
        if (a.filter(v => v && typeof v === "object" && identity(v) === identity(item)).length !== 1) return null;
      }
      slots.push({ path, index, identityKeys });
      for (const k of ["_id", "id", "type", "source"]) guardPaths.add(path + "." + index + "." + k);
    }
  }
  for (const doc of documents) for (const path of writePaths.concat([...guardPaths])) if (!__fieldAtom(__fieldValue(doc, path).value) || typeof __fieldValue(doc, path).value === "number") return null;
  for (const path of writePaths) if (path === "belonged_group" || [...guardPaths].some(g => /\.(id|_id|type|source)$/.test(g) && (g === path || g.startsWith(path + ".")))) return null;
  return { version: 1, writePaths: writePaths.sort(), guardPaths: [...guardPaths].sort(), arrays: slots };
}
function __fieldProjection(doc, policy) {
  return { values: Object.fromEntries([...new Set(policy.writePaths.concat(policy.guardPaths))].sort().map(p => { const v = __fieldValue(doc, p); return [p, v.present && !__fieldAtom(v.value) ? { present: true, unsupportedType: true } : v]; })),
    arrays: policy.arrays.map(slot => { const a = __fieldValue(doc, slot.path).value, item = Array.isArray(a) && a[slot.index]; const identity = v => __hash(slot.identityKeys.map(k => __fieldValue(v, k))); return { path: slot.path, index: slot.index, valid: !!item && typeof item === "object" && a.filter(v => v && typeof v === "object" && identity(v) === identity(item)).length === 1 }; }) };
}
function __fieldDocumentsMatch(expected, current, policy) {
  if (expected.length !== current.length) return false;
  const map = new Map(expected.map(d => [__hash(d._id), d]));
  return map.size === expected.length && new Set(current.map(d => __hash(d._id))).size === current.length && current.every(d => map.has(__hash(d._id)) && __hash(__fieldProjection(d, policy)) === __hash(__fieldProjection(map.get(__hash(d._id)), policy)));
}
function __fieldHashes(docs, policy) { return docs.map(d => ({ id: __encode(d._id), hash: __hash(__fieldProjection(__encode(d), policy)) })); }
async function __fieldRollback(request, before, afterHashes, collection, session, policy) {
  const current = await __findByIds(collection, before, session);
  if (current.length !== before.length || current.some(d => { const h = afterHashes.find(h => __hash(h.id) === __hash(__encode(d._id))); return !h || h.hash !== __hash(__fieldProjection(__encode(d), policy)); })) __fail("MONGODB_ROLLBACK_CONFLICT", "protected fields changed");
  for (const doc of before) {
    const update = {};
    for (const p of policy.writePaths) {
      const v = __fieldValue(__encode(doc), p), op = v.present ? "$set" : "$unset";
      (update[op] || (update[op] = {}))[p] = v.present ? __decode(v.value) : "";
    }
    const result = await collection.updateOne({ _id: doc._id }, update, { session });
    if ((result.matchedCount != null ? result.matchedCount : result.n) !== 1) __fail("MONGODB_ROLLBACK_CONFLICT", "protected target disappeared");
  }
}
async function __assertFieldLive(manifest, client) {
  if (__readImportFile(manifest.mutationId, "managed-retirement.json")) __fail("MONGODB_EXECUTION_ORIGINAL_PROTECTED", "managed task permanently retired");
  if (manifest.fieldLineage) {
    if (__hash(manifest.fieldLineage.source) !== __hash(__fieldSource())) __fail("MONGODB_MUTATION_POLICY_CHANGED", "field child connection profile changed");
    if (!__request.execution || __request.execution.version !== 2 || __request.execution.mutationId !== manifest.mutationId || __request.execution.planHash !== manifest.planHash) __fail("MONGODB_EXECUTION_IDENTITY_INVALID", "protected field child execution required");
    const control = __readImportFile(manifest.fieldLineage.controlId, "field-control.json");
    if (!control || control.candidate.planHash !== manifest.planHash || __planHash(control.candidate) !== control.candidate.planHash || __hash(control.candidate.fieldLineage) !== __hash(manifest.fieldLineage)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "field retirement control required");
    for (const target of manifest.fieldLineage.closedTargets) {
      const closed = __readImportFile(target.mutationId, "managed-retirement.json"), old = __readImportFile(target.mutationId, "manifest.json");
      if (!closed || old && (old.status === "committed" || old.planHash !== target.planHash || __planHash(old) !== old.planHash)) __fail("MONGODB_EXECUTION_REVIEW_CONFLICT", "retirement missing or late commit observed");
    }
  }
  for (const item of manifest.kind === "transaction" ? manifest.beforeOperations : [manifest]) if (item.fieldProtection || item.collectionIdentity) {
    if (item.fieldProtection && item.fieldProtection.source && __hash(item.fieldProtection.source) !== __hash(__fieldSource())) __fail("MONGODB_MUTATION_POLICY_CHANGED", "field connection profile changed");
    const uuid = await __importPreconditions(client, item.request);
    if (__hash(uuid) !== __hash(item.fieldProtection ? item.fieldProtection.collectionIdentity : item.collectionIdentity)) __fail("MONGODB_COLLECTION_IDENTITY_CHANGED", "field guarded collection changed");
  }
}
`;
