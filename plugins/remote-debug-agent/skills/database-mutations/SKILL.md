---
name: database-mutations
description: Safely plan, confirm, commit, inspect, and roll back bounded MongoDB document, index, import, and resumable bulk mutations through the structured Remote Debug Agent tools. Use this for database writes, updates, soft deletes, index changes, and business workflows composed from those operations.
---

# Database Mutations

Business ID/key values can be opaque `rda_ref_v1_…` references. Reuse a complete
reference directly in structured filters, documents, updates or bulk expected
values; the local wrapper restores its BSON/EJSON type before validation. Never
wrap references in `$oid`, concatenate them into text/shell, or calculate an
optional `chunkHash` from them: omit it and use the Agent's returned hash.
References are bound to a protected local context and target database. The host
can reattach the same local context file after MCP/Manager/computer restarts;
otherwise query again. Never request its capability or encryption key in chat.
Mutation/job IDs, hashes and confirmations retain their existing meanings and
authorization requirements.

On `BUSINESS_OPERATION_RECONCILIATION_REQUIRED`, inspect the existing mutation
journal or bulk job with the same instance and immutable plan hash. Do not
create a replacement job or change arguments to bypass the uncertain intent.
The local store can recognize an exact matching remote terminal result without
replaying the write. For an interrupted bulk job, inspect its lease/recovery
state before using the existing resume flow within the original approval.

Use `remote_debug_mongodb_recover_operation` with the same explicit instance,
database and the error's `intentId`. Its default `mode=inspect` reads local state;
`mode=reconcile` lets the Manager fetch exact remote evidence. For ordinary
document/index/transaction prepare, reconciliation can return the existing plan
or fence a provably unprepared attempt in the technical journal. Only after it
reports `rejected_before_dispatch` may the identical prepare be retried within
the same intent; do not change its parameters or create a replacement plan.
`prepared` returns the existing plan and still requires the normal commit
confirmation. Bulk prepare now records the exact request/attempt and accepted
chunk hash through the Manager. A verified pre-SSH rejection is
`rejected_before_dispatch`; an unclaimed attempt can be atomically fenced.
Positive chunk/manifest evidence (and the exact sealed plan for an end marker)
can recover a lost reply as `complete`; this means preparation delivery only,
never business execution. A dispatched attempt without that evidence stays
`uncertain` with `bulk_prepare_evidence_required`. Historical bulk envelopes
without this protocol return `legacy=true` and `bulk_prepare_identity_required`;
do not invent an identity from an error shown in chat or a missing job.
Legacy ordinary intents without a verifiable identity remain protected
with `legacy_evidence_required`; missing lists/indexes and elapsed lock age are
not recovery proof. Never clear a journal, local record or lock to bypass this.

For an import error that did not expose intentId, use
`remote_debug_mongodb_resolve_import` in the original attached context with
explicit instance/database, originalOperationId/importId and the fixed protocol
requestDigest (`prepareRequestDigest(importPreparePayload(originalArgs))`, not a
file hash or a digest of opaque aliases). It only reads exact protected records
and existing preparation receipts. Missing, ambiguous, legacy or inadequate
records remain unresolved. `mode=observe` on the ordinary recovery tool shares
this read-only evidence path; it never fences an attempt or updates protection.
Only an already durable exact rejection can return rejected_before_dispatch.
No-intent records without a trusted dispatch-termination certificate stay
unresolved; never reconstruct a historical receipt from logs or missing plans.
A returned positive observation does not authorize retry or execution. Preserve
all original identities, locks, windows and protected state.

For an original historical bulk intent, use the same tool with
`mode=historical` in its original protected context. Without `originalRequest`
it returns bounded Manager/worker log diagnostics and a protected-record
fingerprint. To seek recovery, provide the exact original bulk input as
`originalRequest`; this is a candidate for keyed identity verification, not
evidence and not another upload. The Manager verifies the original intent's
keyed JSON identity before reading the exact remote chunk/manifest/plan. Only
positive matching remote evidence can complete preparation delivery, preserving
the original intent/job and an audit event. Missing original bytes, request
mismatch, missing job, plain log validation errors, and caller-supplied proof
cannot discharge protection. `historical_dispatch_evidence_required` means stop;
the reported fingerprint remains unchanged. Never re-upload the candidate to
test it, invent a dispatch ticket, edit protection records, or decode opaque
references. Credential-redacted historical bytes cannot be reconstructed by
guessing. This path never compensates points or authorizes business execution.

After index execute/rollback, `commit_unknown` / `rollback_unknown` are never
permission to repeat DDL. Reconcile the original intent in its original protected
context. The Manager reads the exact mutation/plan and execution acknowledgement,
then performs bounded primary catalog verification; only verified ownership can
complete the receipt and retain compensating rollback evidence. A concurrent
same-spec no-op or a matching index name is not ownership evidence. Historical
`commit_failed` journals without an execution acknowledgement remain uncertain
(`legacy_execution_evidence_required`); do not rewrite them or create replacement
plans. Missing protected context must be restored through its supported context
attachment, not by copying capabilities into chat. Without original trusted
evidence, retain the unresolved receipt and report the independently verified
database state separately. The rollback TTL is a request window, not automatic
rollback or proof that historical compensation can run.

Use the structured MongoDB mutation tools for database changes. Do not use
`remote_debug_run_command`, `mongosh --eval`, arbitrary JavaScript, or a raw
MongoDB URI for writes.

## Required workflow

For sandbox account setup or password resets, use the dedicated
`remote_debug_prepare_sandbox_access` and `remote_debug_configure_sandbox_access`
tools. Configure the password in the selected instance's Dashboard form; never
ask the user to paste it into chat, reuse another instance's password, or send
credentials as tool parameters. Inspect the exact instance, detected MongoDB
version/topology, authenticated execution principal, fixed manager/executor
privileges, configuration file permission change to 0600, expiry and plan hash.
Only after the user explicitly confirms this displayed plan with `确认配置沙盒`,
apply its exact setupId/planHash. Account ownership and role conflicts stop the
workflow. Partial failure requires a fresh prepare; never substitute a command
draft, raw script or HTTP call. Storage collection/index initialization remains
a separate prepared mutation requiring `确认执行`.

1. Confirm the exact instance first. `default` and `test-server` are separate
   targets and their database profiles must never be mixed.
2. Use `remote_debug_mongodb_prepare_write` for a bounded document mutation or
   `remote_debug_mongodb_prepare_index` for an index change. A prepare call does
   not change the database.
3. Inspect the returned operation, database, collection, affected count, target
   ids, changed fields, rollback mode, expiration, and plan hash.
4. Ask the user to confirm the displayed change. Never treat a prepare result as
   permission to commit.
5. Call `remote_debug_mongodb_execute_mutation` with the exact `mutationId`,
   `planHash`, and confirmation phrase `确认执行`.
6. Verify the committed result with the read-only MongoDB tool where practical.
7. To undo a committed mutation, call
   `remote_debug_mongodb_rollback_mutation` with the same `mutationId` and
   `planHash` plus `确认回滚`.

## Safety boundaries

- Writes require explicit instance-level enablement and database/collection
  allowlists.
- Document writes are bounded and use a MongoDB transaction. Updates require an
  `_id` scope; `updateMany` requires an explicit bounded `_id.$in` list.
- Only `$set`, `$unset`, and `$inc` are accepted by the generic update tool.
- Ordinary mutation/transaction tools support guarded numeric array paths such
  as `booking_orders.12.origin_status`. Read the current index first and include
  the element identity in the filter (for example `booking_orders.12.origin_id`)
  along with the document `_id`. Every indexed prefix requires a filter guard;
  positional operators and sparse array extension are rejected. Canonical
  indexes 0–99999 are supported. Do not relax payload or journal limits.
- To append a missing snapshot, `$set` one full element at the current array
  length and filter that exact tail path with `null`. Also use a bounded
  `booking_orders.origin_id: {$nin: [...]}` absence filter to prevent duplicates;
  include both BSON ObjectId and string forms if needed. `$nin` accepts 1–1000
  values only in filters. Read the new length before preparing another append.
  The normal before-image conflict checks and transactional rollback still apply.
- Insert documents must contain an explicit `_id` so their inverse is exact.
- Index creation and removal are compensating operations, not document
  transactions. Never create an index implicitly as part of a business write.
- A rollback must stop on `MONGODB_ROLLBACK_CONFLICT` if another operation has
  changed the target after the commit.
- Journal files are temporary and owner-only under the configured target
  `/tmp/remote-debug-agent/mutations` directory. Treat an expired or missing
  journal as not recoverable.
- Do not expose credentials, connection strings, or complete sensitive
  before-images in conversation output.

## Business workflows

For bulk inserts or data seeding, use `remote_debug_mongodb_prepare_import`.
It accepts up to 10000 documents / 4 MiB per input chunk, automatically split into
transactions of at most 2000 documents / 512 KiB (also capped by the instance's
`maxImportBatchDocuments`). All documents need explicit unique `_id` values;
existing documents are rejected rather than overwritten. Ordinary mixed
transactions retain their 20-operation limit.

Inspect every returned batch plan before committing the authorized batches with
the existing execute tool. Atomicity and rollback apply to individual batches,
not the whole dataset. `prepare_partial` means preparation stopped; inspect
`failedBatch` and the returned plans instead of reporting complete preparation.
Keep the exact input chunk, `importId`, order and options unchanged when retrying
prepare to recover the same journals. Repeating a committed batch does not
reinsert it. `commit_retryable` / `rollback_retryable` can reuse the same plan;
unknown or started outcomes require inspection before further action. Never
infer ownership of existing documents merely because their contents match.

For a project-specific action such as adding a member to a restaurant, first
use read-only queries to resolve and validate the restaurant and member, then
prepare a narrow domain mutation. Prefer a dedicated business tool with named
parameters and project invariants over exposing arbitrary collection, filter,
and update fields. If multiple document changes are required, keep them in one
transaction where possible and roll back child steps in reverse order when a
cross-service compensation is unavoidable.

## Resumable bulk jobs

For large different-value updates or cross-collection writes, follow
[`references/mongodb-bulk.md`](references/mongodb-bulk.md). Use the seven
`remote_debug_mongodb_*bulk*` tools only when the selected instance has bulk
changes explicitly enabled. The reference explains storage initialization,
chunk identity, preflight, authorization, long-running job recovery, verification,
rollback, and redacted examples. Do not substitute a script, shell command, or
direct HTTP call for the structured tool workflow.

## TTL index policy (2.2.2+)

The generic index tool supports only non-TTL indexes and `unique`/`sparse` options. Do not request `expireAfterSeconds` or suggest a shell/command-draft workaround when `MONGODB_TTL_INDEX_REJECTED` is returned. TTL drops and restoring dropped TTL indexes are rejected because index rollback cannot recover automatically deleted documents. A legacy committed TTL creation may still be rolled back by removing the exact unchanged index; clearly explain that already deleted documents will not be restored. The fixed `__remote_debug_bulk_receipts` collection is reserved for internal bulk receipts; business operations must not target it. Only the dedicated bulk-storage workflow may initialize its fixed TTL index after ownership validation.

## Storage sandbox (2.3.0+)

Use the dedicated sandbox management tools for plugin capacity and redacted audit/job events. New bulk receipt databases are separate from business allowlists; old jobs retain their original storage. Remote management needs a separate sandbox-only connection profile and fails closed for overprivileged credentials. Do not delete old business-database receipt collections. Prepare cleanup and present its exact job and scope before an explicitly authorized 确认清理; no cleanup is allowed before the rollback window plus 24 hours has expired.

2.3.1 retains server-side task and rollback records while restricting the bulk
sandbox file boundary. Unknown task-envelope fields, caller-selected file paths,
linked files and unsafe ownership/permissions are rejected. Fixed capacity limits
are published in capabilities, including reserved control space. On quota or
event-log errors, stop new work and inspect existing job state; never bypass the
limit with a command, change file permissions, or delete active recovery records.
Business text remains data and must not be executed as a script. Content relevance
and content-specific authorization belong to the user's separate future guard;
do not pretend JSON formatting or code-keyword filtering establishes that policy.

## Final task deliverables

When this user task concludes, follow [final-result publication](../final-results.md)
to save its final summary and requested files through the unified local module.
Do not archive intermediate responses, polling, checkpoints, or pending plans.

## Standalone permanent bulk-job termination

When the user decides a bulk job must never resume (for example its immutable
guards have changed), use the independent administrator workbench's
“永久终止任务”. Review the explicit instance, configured database, existing
jobId, immutable planHash and reason. The workbench reads the current job,
binds its state to a five-minute review and requires the exact phrase
`我确认永久终止此任务，不再恢复或重试` plus fresh native OS owner verification.
MCP, a context capability, Manager token or a caller-provided actor/receipt
cannot approve termination. No new business task is created.

Approval permanently closes this job's local upload/execute/resume/rollback
admissions before the fixed worker helper writes a remote retirement record.
The Manager independently reads that record back. `termination_pending` means
local admissions are closed but remote acknowledgement is incomplete; report
that distinction and finish only this termination through a fresh workbench
review. A lost reply or restart never reopens the job or runs business writes.
`terminated_unknown` preserves historical and legacy in-flight uncertainty;
it does not certify cancellation of old dispatched transactions. Plans,
receipts, before-images, risk lineage and protections remain pinned, with no
automatic business rollback or cleanup. Existing risk-approval expiry does
not block this independent termination flow.

After termination, do not retry or refresh the old job/plan. Any future business
work needs a separately prepared new identity and guards based on current data,
its own review and execution authorization. Never create that task merely to
terminate this one.

## Original-intent disposition and human-approved risk replacement

`remote_debug_mongodb_disposition` retains the original protected context and
requires explicit instanceId/database. prepare / inspect / quarantine preserve
the original uncertain record; quarantine separately requires the displayed
reviewHash and `确认隔离原意图`. Its instance-wide local write-admission hold is
not a remote cancellation certificate. Never clear that hold or original locks.
The legacy admit_replacement mode remains a denial-only compatibility endpoint.

When historical evidence cannot determine the outcome, use prepare_risk with
that dispositionId/reviewHash, exact originalRequest and an exact
replacementRequest. The candidate is a proposal, not another job or upload.
For bulk, only a complete first chunk is supported. Its business effects, recipients,
amounts, unit order and batch expiry dates must equal the original; only scalar
preimages on updated paths and explicit remediation_job_id/job_id associations
can change. Identity/absence guards, payload changes or extra units are rejected.
Changed guards produce a different exact review. Do not put the unauthorized
52 records into this case's proposal or reset original batch dates.

For an uncertain `/mongodb/imports/prepare`, provide the exact original import
input and a replacement import input. Only `importId` may change: preserve the
same target, collection, documents (including BSON field order), document order,
batchSize, purpose and rollback TTL options. Never wrap an import in bulk units.
The plan binds both ordered inputs and all deterministic transaction batch
identities. Manager observations show exact matching batch manifests/plan hashes,
current statuses or a bounded missing/conflict/unavailable result. Missing
receipts never prove non-execution. Original bytes, uncertain history and recovery
evidence stay pinned, including historical imports without an importId identity.

The same independent workbench and fresh native OS verification approve import
plans. Approval closes only the original import and its exact known batch IDs.
`create_replacement` records and reads back durable import retirement/lineage
controls before reserving one replacement intent, then prepares its exact batches
without business writes. Do not seal an import with bulk tools. Inspect all
returned batches and use normal mutation execute/rollback confirmations on each
exact mutationId/planHash. Atomicity and rollback remain per batch. A partial
prepare is explicitly partial. A terminal partial receipt can continue preparation
with the exact same input/intent (or the same approved create_replacement plan);
the prefix evidence and existing batch plans are preserved. An unknown attempt
cannot be repeated. Lost replies reconcile the same import intent
using positive exact receipts; absent/incomplete evidence stays uncertain. Do not
change importId, repeat an uncertain dispatch or clear controls to recover it.
Expired approval requires a fresh review of the same replacement identity.

`BUSINESS_DISPOSITION_INPUT_INVALID` means the original or proposed first chunk
failed local bulk validation before risk-plan storage or remote dispatch. Check
the exact chunk's document shape, IDs, allowed collections, value limits and
identity/array guards. It is not a storage outage or permission to upload a
different job. Credential redaction that changes the exact input still requires
`BUSINESS_DISPOSITION_ORIGINAL_BYTES_REQUIRED`; never reconstruct lost bytes.

inspect_risk exposes the policy version, exact input/effect digests, expiry,
Manager-observed remote job status and residual risks. Optional reviewMemo is
bounded and sanitized, explicitly a caller statement rather than verified proof.
Preserve dates and evidence timestamps; do not describe an older business snapshot
as current. historicalOutcome remains unknown.

New plans use human-risk-acceptance-v2. The independent administrator is the
final authority for the remaining uncertainty: external migration receipts and
instance-wide quarantine are NOT prerequisites for this policy. Do not trap human
review behind machine certainty that cannot be obtained. Already-quarantined
instance holds remain intact; this flow does not silently remove them.

Final approval MUST happen in the independent human administrator workbench:
open “未知任务风险处置”, read the exact riskPlanId in that authenticated session,
review facts, gaps, old/new identities, effects and duplicate/late-commit risks,
and type `我接受历史结果未知的风险，并批准建立此替代任务`.
Fresh native OS owner verification is mandatory. Manager credentials, a privacy
capability, chat confirmation, MCP arguments or a caller-supplied actor/proof
cannot substitute. Never ask for an administrator password in chat. Development
permission does not approve any real plan.

Approval closes the original job's managed local admissions and active task flag,
pins its original uncertain record unchanged, and records who accepted which
risks. create_replacement next writes and verifies an exact durable retirement
record in the remote sandbox using the fixed internal Node helper, then records
the unique replacement intent and both directions of the lineage. Missing remote
jobs receive a control tombstone, not fabricated historical upload/execute data.
Unsupported caller-provided result/proof or retirement routes remain unavailable
through public MCP. Retired control records are never eligible for sandbox cleanup.

Termination here covers managed admissions and cooperative workers. It does not
prove that previously dispatched fence-unaware helpers, authenticated sessions or
in-flight MongoDB transactions were cancelled. Those unknowns are disclosed for
human acceptance, not falsely certified away. A new helper checks retirement
before work and before commit; races or older code can still leave late effects.
History is never rewritten as “proven not executed”.

Legacy plans retain their old external-fence requirements and signatures; their
approvals are never promoted to this new policy. Re-prepare the exact proposal
under v2, review its new identity/hash and obtain a new native human approval.
Do not use an old riskPlanId or old approval to bypass the policy transition.

After the human approves the exact plan, create_replacement consumes its
riskPlanId and approved reviewHash. After remote retirement acknowledgement, it atomically records
one replacement intent, admission gate and audit lineage, then uploads only the
approved first chunk through the existing protected prepare protocol. It never
executes business writes. Lost replies reconcile the same intent; never change
job/arguments to retry. Only that candidate and its derived empty seal are
allowed through the hold. Seal using the normal prepare_bulk tool (chunkIndex=1,
empty units, endOfUpload=true, same purpose/TTL). Only an exact accepted sealed
plan admits normal execute/resume/rollback for its immutable planHash; business
execution retains its existing explicit confirmation and rollback rules.

The plan lasts one hour; v2 approval lasts at most fifteen minutes and no longer
than the plan. Legacy approval also remains bounded by its external receipt. Expiry or changed evidence requires fresh review and
native confirmation of the same identity; it does not authorize another job.
Only one replacement may be established per original disposition. A preparation
conflict is a failure to inspect, not permission to create a different task.
The same replacement identity is reused after expiry or a lost reply.
No deployment, migration, real disposition or new business job is performed just
to verify this feature; use disposable local fixtures.

New import prepare envelopes support atomic closure of an unclaimed attempt.
Only a Manager/store `rejected_before_dispatch` result allows identical input
to reserve a new attempt within the same intent. A delayed claim is fenced; a
claim that wins first stays uncertain without exact positive remote evidence.
Worker configuration mismatch is refused before transport, without automatic
restart. Inspect in-flight work before explicitly refreshing; a refresh failure
or a missing receipt never proves that an earlier request did not execute.

### Explicit collection preparation and import execution recovery

Imports require an existing ordinary collection, sessions/transaction topology
and an observable collection UUID; prepare can return `prepare_rejected` with
an exact `preflight_rejected` receipt. Inspect its code/diagnostic. Continue only
with identical input/importId after addressing the explicit prerequisite; no
missing/unknown receipt permits redispatch. A changed collection UUID requires a
fresh separately reviewed import plan, never rewriting a historical one.

If a collection is intentionally needed, use
`remote_debug_mongodb_prepare_collection` for one allowlisted empty ordinary
collection. Inspect its target, plan hash, permissions and
`rollbackMode=retained_non_rollbackable`, then obtain separate `确认执行` and use
the ordinary execute tool. It grants no permissions, creates no business index,
and does not support drop rollback. Concurrent/same-name objects are never
adopted; later data must never be deleted to undo collection initialization.

The `commit_retryable`/`rollback_retryable` label alone is insufficient. For new
protocol-2 import executions, reconcile the original intent; only its exact
safe terminal receipt can return `retryable`. A subsequent explicit call with
the same plan, intent and actual confirmation reserves a new attempt. Do not
repeat an old attempt, change task identity or clear locks. Unknown commit,
failed abort or rollback unknown remain protected. Historical records without
these receipts remain uncertain even when current data is empty. Bounded
error diagnostics contain category, phase and numeric server code, never raw
errmsg or business documents.


## Independent import execution risk acceptance (human-execution-risk-v1)

An import **execute** intent that remains uncertain (including legacy .2 records
with `legacy_execution_evidence_required`) has its own human review. Reapproving
`human-risk-acceptance-v2` preparation cannot authorize it. Machine reconciliation
continues to require exact receipts; human acceptance never creates such proof.

Use `remote_debug_mongodb_disposition` with explicit original instance/database,
`mode=prepare_execution_risk`, the protected execute `intentId`, and the existing
unique replacement `riskPlanId`. The Manager reads the original immutable batch,
exact execution operation/attempt (legacy unknown attempt stays null), existing
retirement/unique-import lineage, ordered documents and current collection UUID.
No historical terminal receipt is required for human review. Missing authoritative
original execution identity or lineage still fails closed; do not invent them.
The bounded independent review supports at most 128 KiB of exact document JSON.

Read `mode=inspect_execution_risk` with the returned execution review riskPlanId.
In the independent administrator workbench select **执行结果未知（独立批准）**,
load that review, inspect exact instance/database/collection, intent/operation,
legacy protocol gaps, unchanged input/types/field and document order, old/new UUID,
new child mutationId/planHash, expiry and late/duplicate/partial-success risks.
Final approval needs a fresh native OS identity check and the exact displayed
risk phrase. Chat, MCP, Manager tokens, caller proof and old preparation reviews
cannot approve; no business write occurs on approval.

After approval, `mode=continue_execution` with that execution review riskPlanId
and reviewHash consumes one durable reservation and prepares **one child batch
inside the same importId**. This is an explicit new immutable plan, especially
when the legacy plan lacked UUID. Original mutation/hash, unknown record, all
attempts and the existing unique replacement lineage remain pinned. This is not
a second replacement import or a rewrite of old v2 receipts. Repeating this
structured continuation recovers only the same child after a lost reply/restart;
it never executes documents. Inspect the child, obtain a separate explicit
business confirmation for its exact mutationId/planHash, then use normal execute.
Only child-owned acknowledged commits may use normal guarded rollback; never
roll back an unknown historical import or drop a retained collection.

The human review expires after 15 minutes (the workbench read window is five
minutes), and the child request/rollback window is bounded by that fixed expiry.
Expired, unreserved drafts/approvals require a new explicit review revision;
reserved identities are never silently changed or replaced. A reservation with
lost replies can finish an already-durable remote child even after expiry, but
cannot create a new child after expiry. A UUID/fact drift after local reservation,
failed durable storage or an unreclaimed old helper lock remains an explicit
safety stop: inspect the same review, do not clear locks or create another review
identity/import. New unknown executions never automatically redispatch or acquire
another human child through this flow. Exact machine evidence remains available
separately; late acknowledged original commits close child admission and are
kept as separate audited observations without relabelling human acceptance as
safe_terminal, not-executed or committed.

Only managed future dispatch is closed. Already-dispatched legacy code may still
commit; that residual risk is displayed and explicitly accepted, never described
as global credential fencing. Current zero counts, lists, commit_retryable and
lock age are not execution evidence or approval.

## Ordinary document/transaction unknown execution: independent human review

For an uncertain ordinary mutations/execute intent, including legacy_execution_evidence_required with a remote planned manifest, use remote_debug_mongodb_disposition with original explicit instanceId/database, mode=prepare_document_execution_risk and intentId. Do not supply an import riskPlanId. The Manager fetches the original immutable manifest, exact operation identity, current preimages and collection UUIDs. Missing execution acknowledgement is a disclosed gap; planned, unchanged data and absent receipts never prove non-execution. Only document/transaction plans are supported here; unchanged original requests and preimages are required. Drift fails closed.

Inspect with inspect_execution_risk. In the independent administrator workbench choose 执行结果未知（独立批准）, review the exact original and child identities, effects, preconditions, expiry and late/duplicate/partial success risks, type the displayed phrase and complete fresh native OS owner verification. Chat, Manager token, MCP and invented actor/proof cannot approve. Approval never executes business writes.

After approval use continue_execution with the exact riskPlanId/reviewHash. It reserves and prepares one linked child plan, never changes original history or clears locks. A lost reply or concurrent busy response can recover only that same reservation. Review the returned mutationId/planHash and obtain separate actual business execution confirmation before normal execute. Only a known committed child can use ordinary guarded rollback. A child becoming unknown cannot obtain another human child. Original unknown remains pinned; late exact observations close child admission. Previously dispatched legacy helpers may still commit; approval explicitly accepts that residual risk. Plans expire after fifteen minutes; do not change identities to bypass expiry or protection.

### Review preimage conflict diagnostics (2026-11-24.2)

BUSINESS_EXECUTION_RISK_PREIMAGE_CHANGED is a remote prerequisite refusal, not local storage corruption. It creates no risk plan and permits no business retry. Ordinary document/transaction review compares preimages by exact document identity and canonical typed values, consistent with normal commit guards; object-key order and query-result order alone do not constitute value drift. Array order, BSON/EJSON types, document identities, values, original requests and effects remain protected. Import ordered-request comparison is unchanged. Do not clear local protection, change identity or refresh true changed preimages to bypass a conflict. A previously masked BUSINESS_STORAGE_UNAVAILABLE can have been a remote MONGODB_MUTATION_CONFLICT; inspect only bounded metadata and the same protected intent. A compatible new worker/helper and Manager must be loaded before repeating review preparation; no risk approval is implied.

## Independent ordinary retirement and replacement (human-ordinary-retire-replace-v1)

When strict prepare_document_execution_risk reports PREIMAGE_CHANGED, the separate mode prepare_document_replacement_risk accepts only the original explicit instanceId/database/intentId. It accepts no replacement request, actor or proof. Manager reads the original immutable effects and current exact typed preimages/UUIDs; inspect_execution_risk presents field-level original/current differences and the exact derived child patch in the independent administrator workbench. Original filters and document identities must still hold. Only original set/unset effects are eligible; whole-container assignments are narrowed to originally changed scalar leaves so unrelated current fields are retained. Structural changes, unsupported operators, changed guards, target/array identity drift or unsafe shapes fail closed. Do not override these rejections or create a normal prepare_transaction to bypass them.

The workbench execution stage explicitly labels 终止并替代 and requires its own displayed phrase and fresh native OS owner verification. Chat, MCP and Manager tokens cannot approve. Approval permanently ends original future managed local scheduling and marks its task retired_unknown; it does not relabel the original execution, cancel every old in-flight helper, execute writes or grant unknown historical rollback ownership. Original unknown, approvals, revisions and journal bytes remain pinned.

After human approval, continue_execution reserves one child and durably records original retirement/lineage before publishing it. Manager performs a separate fixed worker readback and only then admits the exact child. Repeated/concurrent/lost-reply calls can recover only that reservation; they cannot clear locks or allocate another child. A reserved child remains protected until readback succeeds. Inspect its exact mutationId/planHash, then obtain separate normal business execution confirmation. Known child commits retain exact guarded rollback to their reviewed current preimages. Expiry, changed current data/UUID, late original commit and unknown child execution remain protected; a child cannot get another replacement. Strict continuation and import byte-order policies remain separate.

### Read-only reserved execution observation (.20261124.4)

For an approved retire/replace plan whose continue_execution failed or expired, first use remote_debug_mongodb_disposition with the same explicit instanceId/database, mode=observe_execution and the original riskPlanId. No reviewHash/confirmation/proof/snapshot is accepted from callers. The Manager obtains the exact protected approved snapshot itself. This does not reserve, consume, publish, renew approval or change expiry/identity/state.

comparison reports exact_bytes, serialization_only, current_values_changed, collection_identity_changed, source_changed, original_facts_changed or observation_unavailable with a bounded remoteCode. retirement and child report not_observed, exact_record_observed/exact_plan_observed or conflict. not_observed never proves no dispatch. An unavailable comparison is not permission to retry. This is the supported way to check remote retirement/child publication after local state became reserved; local reserved alone cannot prove their presence or absence.

For replacement consumption, the exact originally approved snapshot is Manager-fetched and digest-checked. Only semantically identical typed current preimages with unchanged UUID/source/original effects may use those same approved bytes despite JSON traversal/query order differences. The approved child mutationId/planHash, reviewHash, proposalDigest, approval and expiry are never recomputed or extended. True fact drift returns BUSINESS_EXECUTION_RISK_SNAPSHOT_CHANGED and remains protected. A local reservation without positive remote control cannot publish a fresh child after the original expiry; a previously durable exact remote control can only finish that same publication, never renew the business/rollback deadline. Imports and strict continuation retain their original policies.

## Field-scoped repairs and independent revision (20261124.6)

For an existing stale/expired/reserved ordinary risk review, use disposition mode=prepare_field_revision with explicit original instanceId/database and the PREVIOUS riskPlanId. It creates a NEW independent field review; never pass old reviewHash/confirmation as approval or change old reserved/expiry. For the first field review without a previous risk plan, use prepare_field_replacement_risk with the original intentId. No caller replacement input/guard removal/actor/proof is accepted. Original filters, group ownership, typed target IDs, URL element IDs/type/source/position/uniqueness and collection UUID must still hold. Related drift or unsupported predicates/effects/types fails closed; do not bypass it with a normal new prepare.

The independent workbench execution stage shows 字段级终止并替代、新独立审核、旧审批不沿用, exact write/guard paths, old review/candidates, current scoped preimages and ignored unrelated differences. New native OS owner verification and this review's displayed phrase are mandatory. Approval and normal business execute remain separate. After approval, continue_execution with the NEW riskPlanId/reviewHash durably closes managed original and every prior candidate, records one linked child and verifies fixed remote readback before admission. Inspect/observe the same new ID. Confirm its child mutationId/planHash separately for execute. Old unknown/history/approval/expiry/records remain pinned; missing remote records never prove no dispatch. Known late original/old-candidate commits stop new execution. No global cancellation of already dispatched legacy helpers is claimed.

Normal new document/transaction prepares automatically derive field protection only for safely supported scalar set/unset effects and predicates; unsupported operations stay strict, mixed plans disclose per-operation protection. Both policy and UUID/source are hash-bound. Historical whole-container set is narrowed to its originally changed scalar leaves for field replacement. Unrelated fields survive every phase and field-only rollback; arrays cannot retarget by reorder or duplicate identity. Existing full-document plans/approvals keep their original semantics. A failed/new unknown child never auto-dispatches; another explicit revision needs a fresh independent human approval and closure of all previous candidates. Use the latest blocked review ID for another revision, never mutate its reservation or extend its expiry.
