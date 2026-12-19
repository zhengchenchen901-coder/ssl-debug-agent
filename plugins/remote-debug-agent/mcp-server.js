import { importReviewDiagnostic } from "./review-diagnostic.js";
import { mutationDiagnostic } from "./mutation-diagnostic.js";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import environmentReport from "./environment-report.cjs";
import diagnosticDashboard from "./diagnostic-dashboard.cjs";
import localAuth from "./local-auth.cjs";
import { createOutputGuard, GUARD_BLOCKED, isSensitiveKey } from "./output-guard.js";
import { createBusinessPrivacy } from "./business-privacy.js";
import { createBusinessStorage } from "./business-storage.js";
import { importPreparePayload, isImportRequest, bulkPreparePayload } from "./prepare-protocol.js";
import { createOutputPreviewPublisher, outputPreviewMetadata } from "./output-preview.js";
import { FINAL_RESULT_TOOLS, callFinalResultTool } from "./final-results.js";
import {
  migrateLegacyData,
  normalizeWindowsExtendedPath,
  readRuntimeManifest,
  resolveConfigPath,
  resolveDataDir,
} from "./runtime-support.js";

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const AGENT_API_VERSION = 2;
const DEFAULT_AGENT_PORT = 4343;
const DEFAULT_SSH_PORT = 22;
const PROBE_TIMEOUT_MS = 1500;
const START_TIMEOUT_MS = 7000;
const AGENT_START_LOCK_TTL_MS = 30_000;
const AGENT_START_LOCK_POLL_MS = 250;
const FALLBACK_PORT_ATTEMPTS = 100;
const AGENT_LEASE_TTL_MS = 45_000;
const AGENT_LEASE_HEARTBEAT_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_FILE_TIMEOUT_MS = 60_000;
const MAX_FILE_TIMEOUT_MS = 300_000;
const DEFAULT_MONGODB_TIMEOUT_MS = 60_000;
const MAX_MONGODB_TIMEOUT_MS = 300_000;
const DEFAULT_MONGODB_MUTATION_TIMEOUT_MS = 120_000;
const MAX_MONGODB_MUTATION_TIMEOUT_MS = 600_000;
const DEFAULT_READ_MAX_BYTES = 256 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_APPROVED_COMMAND_TTL_MS = 30 * 60 * 1000;
const DEFAULT_APPROVED_EXECUTION_TIMEOUT_MS = 300_000;
const MAX_APPROVED_EXECUTION_TIMEOUT_MS = 900_000;
const DEFAULT_COMMAND_REVIEW_TIMEOUT_MS = 330_000;
const MAX_COMMAND_REVIEW_TIMEOUT_MS = 930_000;
const MAX_APPROVED_COMMAND_LENGTH = 16 * 1024;
const MAX_APPROVED_COMMANDS = 20;
const DEFAULT_ALLOWED_PATHS = ["/var/log", "/etc/nginx", "/home/app", "/root/.pm2", "/home/github"];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const businessPrivacy = createBusinessPrivacy();
const outputGuard = createOutputGuard({ businessPrivacy });
const businessStorage = createBusinessStorage({ privacy: businessPrivacy, guard: outputGuard, fetchJson: (...args) => fetchAgentJson(...args) });
for (const [key, value] of Object.entries(process.env)) {
  if (isSensitiveKey(key)) outputGuard.remember(value);
}

function safeDiagnostic(...values) {
  try {
    const diagnostic = values.map((value) => value instanceof Error
      ? { code: value.code, message: value.message } : value);
    console.error(JSON.stringify(businessPrivacy.scrubKnown(outputGuard.sanitize(diagnostic).value)));
  } catch { console.error("OUTPUT_GUARD_BLOCKED"); }
}

function rememberConfiguredSecrets(env, dataDir) {
  for (const [key, value] of Object.entries(env)) {
    if (isSensitiveKey(key)) outputGuard.remember(value);
  }
  const registryPath = env.REMOTE_DEBUG_INSTANCE_REGISTRY || path.join(dataDir, ".remote-debug", "instances.json");
  let fd;
  try {
    fd = fs.openSync(registryPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("OUTPUT_GUARD_BLOCKED");
    const registry = JSON.parse(fs.readFileSync(fd, "utf8").replace(/^\uFEFF/, ""));
    for (const instance of registry.instances || []) {
      outputGuard.remember(instance.passphrase);
      outputGuard.remember(instance.mongodb?.sandboxManagementPassword);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw Object.assign(new Error(GUARD_BLOCKED.error.message), { code: "OUTPUT_GUARD_BLOCKED" });
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function readPluginVersion() {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, ".codex-plugin", "plugin.json"), "utf8"),
    );
    return manifest.version || "unknown";
  } catch {
    return "unknown";
  }
}

const PLUGIN_VERSION = readPluginVersion();

function codexHomeDir() {
  return process.env.CODEX_HOME ||
    path.join(process.env.USERPROFILE || process.env.HOME || "", ".codex");
}

function marketplaceNameFromCachePath() {
  const parts = path.normalize(__dirname).split(path.sep);
  const cacheIndex = parts.lastIndexOf("cache");
  if (cacheIndex === -1 || cacheIndex + 1 >= parts.length) {
    return "";
  }

  return parts[cacheIndex + 1];
}

function readMarketplaceSource(marketplaceName) {
  if (!marketplaceName) {
    return "";
  }

  const configPath = path.join(codexHomeDir(), "config.toml");
  if (!fs.existsSync(configPath)) {
    return "";
  }

  const sectionNames = new Set([
    `[marketplaces.${marketplaceName}]`,
    `[marketplaces."${marketplaceName}"]`,
  ]);
  let inSection = false;

  for (const line of fs.readFileSync(configPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inSection = sectionNames.has(trimmed);
      continue;
    }

    if (!inSection) {
      continue;
    }

    const match = /^source\s*=\s*(['"])(.*)\1\s*$/.exec(trimmed);
    if (match) {
      return normalizeWindowsExtendedPath(match[2]);
    }
  }

  return "";
}

function resolveProjectRoot() {
  if (process.env.REMOTE_DEBUG_PROJECT_ROOT) {
    return path.resolve(normalizeWindowsExtendedPath(process.env.REMOTE_DEBUG_PROJECT_ROOT));
  }

  const marketplaceSource = readMarketplaceSource(marketplaceNameFromCachePath());
  if (marketplaceSource) {
    return path.resolve(marketplaceSource);
  }

  return path.resolve(__dirname, "..", "..");
}

const projectRoot = resolveProjectRoot();
let latestMigration = null;
let activeAgentSettings = null;
const leaseClientId = `codex-mcp-${process.pid}-${randomUUID()}`;
let activeAgentLease = null;
let activeAgentRecoveryPromise = null;
const inFlightToolCalls = new Map();

const toolOperationPolicies = {
  remote_debug_inspect_service: { defaultMs: 110000, maxMs: 120000 },
  remote_debug_start_service: { defaultMs: 110000, maxMs: 120000 },
  remote_debug_prepare_sandbox_access: { defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS },
  remote_debug_configure_sandbox_access: { defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS },
  remote_debug_run_command: { defaultMs: DEFAULT_TIMEOUT_MS, maxMs: MAX_TIMEOUT_MS },
  remote_debug_read_file: { defaultMs: DEFAULT_FILE_TIMEOUT_MS, maxMs: MAX_FILE_TIMEOUT_MS },
  remote_debug_list_dir: { defaultMs: DEFAULT_FILE_TIMEOUT_MS, maxMs: MAX_FILE_TIMEOUT_MS },
  remote_debug_list_logs: { defaultMs: DEFAULT_FILE_TIMEOUT_MS, maxMs: MAX_FILE_TIMEOUT_MS },
  remote_debug_list_log_archive_members: {
    defaultMs: DEFAULT_FILE_TIMEOUT_MS,
    maxMs: MAX_FILE_TIMEOUT_MS,
  },
  remote_debug_read_log: { defaultMs: DEFAULT_FILE_TIMEOUT_MS, maxMs: MAX_FILE_TIMEOUT_MS },
  remote_debug_query_logs: { defaultMs: DEFAULT_FILE_TIMEOUT_MS, maxMs: MAX_FILE_TIMEOUT_MS },
  remote_debug_start_log_query: { defaultMs: 30_000, maxMs: 60_000 },
  remote_debug_get_log_query: { defaultMs: 30_000, maxMs: 60_000 },
  remote_debug_control_log_query: { defaultMs: 30_000, maxMs: 60_000 },
  remote_debug_mongodb_query: {
    defaultMs: DEFAULT_MONGODB_TIMEOUT_MS,
    maxMs: MAX_MONGODB_TIMEOUT_MS,
  },
  remote_debug_mongodb_recover_operation: { defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS },
  remote_debug_mongodb_resolve_import: { defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS },
  remote_debug_mongodb_disposition: { defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS },
  remote_debug_mongodb_prepare_write: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_prepare_collection: { defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS },
  remote_debug_mongodb_prepare_index: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_prepare_transaction: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_prepare_import: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_prepare_bulk_storage: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_prepare_bulk: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_execute_bulk: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_get_bulk_job: {
    defaultMs: DEFAULT_MONGODB_TIMEOUT_MS,
    maxMs: MAX_MONGODB_TIMEOUT_MS,
  },
  remote_debug_mongodb_list_bulk_jobs: {
    defaultMs: DEFAULT_MONGODB_TIMEOUT_MS,
    maxMs: MAX_MONGODB_TIMEOUT_MS,
  },
  remote_debug_mongodb_control_bulk_job: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_rollback_bulk_job: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_execute_mutation: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_rollback_mutation: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_mongodb_list_mutations: {
    defaultMs: DEFAULT_MONGODB_MUTATION_TIMEOUT_MS,
    maxMs: MAX_MONGODB_MUTATION_TIMEOUT_MS,
  },
  remote_debug_execute_command_draft: {
    defaultMs: DEFAULT_APPROVED_EXECUTION_TIMEOUT_MS,
    maxMs: MAX_APPROVED_EXECUTION_TIMEOUT_MS,
  },
  remote_debug_review_command_draft: {
    defaultMs: DEFAULT_COMMAND_REVIEW_TIMEOUT_MS,
    maxMs: MAX_COMMAND_REVIEW_TIMEOUT_MS,
  },
};

function normalizeToolTimeoutMs(toolName, value) {
  const policy = toolOperationPolicies[toolName] || {
    defaultMs: DEFAULT_TIMEOUT_MS,
    maxMs: MAX_FILE_TIMEOUT_MS,
  };
  if (value === undefined || value === null) {
    return policy.defaultMs;
  }
  if (!Number.isInteger(value) || value <= 0) {
    const error = new Error("timeoutMs must be a positive integer");
    error.code = "INVALID_TIMEOUT";
    throw error;
  }
  return Math.min(value, policy.maxMs);
}

function createToolOperation(toolName, args = {}) {
  const timeoutMs = normalizeToolTimeoutMs(toolName, args.timeoutMs);
  const controller = new AbortController();
  return {
    operationId: randomUUID(),
    timeoutMs,
    deadlineAt: Date.now() + timeoutMs,
    controller,
    signal: controller.signal,
  };
}

function toolOperationError(operation, code, message, phase, cause) {
  const error = new Error(message);
  error.code = code;
  error.operationId = operation?.operationId;
  error.layer = "mcp";
  error.phase = phase;
  error.retriable = !["OPERATION_CANCELLED", "OPERATION_DEADLINE_EXCEEDED"].includes(code);
  error.cause = cause?.message || cause;
  error.payload = {
    operationId: error.operationId,
    code,
    layer: error.layer,
    phase,
    retriable: error.retriable,
    cause: error.cause,
  };
  return error;
}

function cancelToolOperation(requestId, reason) {
  const operation = inFlightToolCalls.get(requestId);
  if (!operation || operation.signal.aborted) {
    return;
  }
  operation.controller.abort(
    toolOperationError(
      operation,
      "OPERATION_CANCELLED",
      "operation cancelled by MCP client",
      "cancel",
      reason,
    ),
  );
}

const instanceIdProperty = {
  type: "string",
  description:
    "Remote Debug Agent instance id. Optional only when exactly one instance is configured.",
};

function timeoutProperty(defaultMs, maxMs) {
  return {
    type: "integer",
    minimum: 1,
    maximum: maxMs,
    description: `Total operation budget in milliseconds, including queueing, connection, execution, and cleanup. Defaults to ${defaultMs}.`,
  };
}

const serviceIdProperty = { type: "string", pattern: "^[a-z][a-z0-9_-]{0,31}$" };
const serviceHashProperty = { type: "string", pattern: "^[a-f0-9]{64}$" };
const serviceProfileProperty = {
  type: "object", additionalProperties: false,
  required: ["instanceId", "target", "enabled", "cwd", "entry", "mode", "interpreter", "nodeVersion", "pm2Path", "pm2Home", "envFiles", "processes", "maxMemoryRestart", "startupMarker", "persist"],
  properties: {
    instanceId: instanceIdProperty,
    target: { type: "object", additionalProperties: false, required: ["host", "port", "username"], properties: { host: { type: "string" }, port: { type: "integer", minimum: 1, maximum: 65535 }, username: { type: "string" } } },
    enabled: { type: "boolean" }, cwd: { type: "string" }, releaseRoot: { type: "string" }, entry: { type: "string" },
    mode: { type: "string", enum: ["fork"] }, interpreter: { type: "string" }, nodeVersion: { type: "string", pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+$" },
    pm2Path: { type: "string", enum: ["/usr/local/bin/pm2", "/usr/bin/pm2"] }, pm2Home: { type: "string" },
    envFiles: { type: "array", maxItems: 4, items: { type: "string" }, description: "Paths only. Never include env-file contents or secrets." },
    processes: { type: "array", minItems: 1, maxItems: 8, items: { type: "object", additionalProperties: false, required: ["name", "env", "ports"], properties: {
      name: { type: "string" }, env: { type: "object", additionalProperties: false, properties: Object.fromEntries(["NODE_ENV", "PORT", "WS_PORT", "CRON_PRIMARY", "TRANSLATION_ENABLED", "ORDER_AI_ENABLED", "ORDER_AI_ALLOWED_RESTAURANTS"].map(key => [key, { type: "string" }])) },
      ports: { type: "array", minItems: 1, maxItems: 8, items: { type: "integer", minimum: 1, maximum: 65535 } },
    } } },
    maxMemoryRestart: { type: "string" }, restartDelayMs: { type: "integer", minimum: 1000, maximum: 60000 },
    stableMs: { type: "integer", minimum: 3000, maximum: 30000 }, startupTimeoutMs: { type: "integer", minimum: 4000, maximum: 90000 },
    startupMarker: { type: "string", minLength: 1, maxLength: 128 }, persist: { type: "boolean" },
  },
};

const tools = [
  ...FINAL_RESULT_TOOLS,
  { name: "remote_debug_list_service_profiles", description: "List saved instance-bound backend service startup profiles and their current profileHash. Local configuration only; never contacts remote hosts or infers defaults.", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "remote_debug_set_service_profile", description: "Save or remove one verified local service startup profile for an explicit instance. Use only when the user authorizes configuring service startup. Never copy another instance profile or save secret values. Does not start a remote process. Refresh the selected agent worker after configuration changes.",
    inputSchema: { type: "object", additionalProperties: false, required: ["instanceId", "serviceId"], properties: { instanceId: instanceIdProperty, serviceId: serviceIdProperty, profile: serviceProfileProperty, remove: { type: "boolean" } } } },
  ...["inspect", "start"].map(action => ({ name: `remote_debug_${action}_service`,
    description: action === "start" ? "Start missing backend processes from one enabled saved instance profile after an explicit user start request. Requires current profileHash and 启动服务. Uses fixed PM2 fork templates, actual Node/PID/port/env/startup/stability verification, and conditional save. Healthy processes remain unchanged. No delete/restart, arbitrary command, env override or automatic recovery. Inspect partial/unknown outcomes before retrying." : "Inspect one saved instance service profile: verify release, runtime, same-name process identity, PID-owned ports, non-secret environment, startup marker and stability. Never starts, deletes or restarts an application or PM2 daemon.",
    inputSchema: { type: "object", additionalProperties: false, required: ["instanceId", "serviceId", "profileHash", ...(action === "start" ? ["confirmation"] : [])], properties: { instanceId: instanceIdProperty, serviceId: serviceIdProperty, profileHash: serviceHashProperty,
      ...(action === "start" ? { confirmation: { type: "string", enum: ["启动服务"] } } : {}), timeoutMs: timeoutProperty(110000, 120000) } },
  })),
  ...[
    ["remote_debug_prepare_sandbox_access", "Prepare a fixed sandbox-only MongoDB account/role setup without changing database accounts or connection configuration. Requires an existing administrator credential and enabled instance writes. Inspect the returned roles, config permission change to 0600, scope, expiry and plan hash before asking for approval.", { purpose: { type: "string", maxLength: 2000 } }, []],
    ["remote_debug_configure_sandbox_access", "Apply one explicitly approved sandbox account setup. Creates fixed sandbox roles/user, grants only sandbox execution rights, and writes the latest per-instance password to one protected connection profile. Password resets require verified plugin account ownership. Does not modify business documents or initialize collections. Partial setup requires a new prepare.", { setupId: { type: "string", pattern: "^[a-f0-9-]{36}$" }, planHash: { type: "string", pattern: "^[a-f0-9]{64}$" }, confirmation: { type: "string", enum: ["确认配置沙盒"] } }, ["setupId", "planHash", "confirmation"]],
  ].map(([name, description, properties, required]) => ({ name, description, inputSchema: { type: "object", additionalProperties: false, required, properties: { instanceId: instanceIdProperty, ...properties, timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS) } } })),
  ...[
    ["remote_debug_get_sandbox", "Inspect bounded plugin sandbox capacity and job retention state. Uses a sandbox-only management profile for remote storage; does not read business documents.", { area: { type: "string", enum: ["local", "remote"] }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, []],
    ["remote_debug_export_sandbox_log", "Export bounded redacted audit/job events only, without business preimages or credentials. Local export requires only the selected instance; remote export requires jobId.", { area: { type: "string", enum: ["local", "remote"] }, jobId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }, limit: { type: "integer", minimum: 1, maximum: 100 } }, []],
    ["remote_debug_prepare_sandbox_cleanup", "Prepare cleanup for one finished sandbox job after rollback expiry plus 24 hours. Rejects active, retained, legacy or changed jobs; does not delete data.", { jobId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" } }, ["jobId"]],
    ["remote_debug_cleanup_sandbox", "Clean one prepared expired sandbox job and its matching expired technical receipts only. Requires user authorization, cleanupHash and 确认清理. Never deletes legacy business-database collections.", { jobId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }, cleanupHash: { type: "string", pattern: "^[a-f0-9]{64}$" }, confirmation: { type: "string", enum: ["确认清理"] } }, ["jobId", "cleanupHash", "confirmation"]],
  ].map(([name, description, properties, required]) => ({ name, description, inputSchema: { type: "object", additionalProperties: false, required, properties: { instanceId: instanceIdProperty, ...properties, timeoutMs: timeoutProperty(DEFAULT_MONGODB_TIMEOUT_MS, MAX_MONGODB_TIMEOUT_MS) } } })),
  {
    name: "remote_debug_list_instances",
    description:
      "List configured Remote Debug Agent instances, their runtime status, and instance-specific source roots before choosing an instanceId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {},
    },
  },
  {
    name: "remote_debug_get_capabilities",
    description:
      "Read the authoritative Remote Debug Agent security capabilities, policy version, command constraints, common approved paths, per-instance source roots, and limits. This performs no remote operation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {},
    },
  },
  {
    name: "remote_debug_mongodb_query",
    description:
      "Run one bounded read-only MongoDB operation through the selected instance's SSH worker. The worker reads the configured remote application profile and uses its existing MongoDB driver; it never accepts arbitrary JavaScript or shell commands.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operation"],
      properties: {
        operation: {
          type: "string",
          enum: [
            "ping",
            "listDatabases",
            "listCollections",
            "find",
            "findOne",
            "countDocuments",
            "aggregate",
          ],
          description: "Read-only MongoDB operation.",
        },
        instanceId: instanceIdProperty,
        database: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Optional database name; defaults to the selected instance profile.",
        },
        collection: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Collection name for find, findOne, countDocuments, or aggregate.",
        },
        filter: {
          type: "object",
          description: "MongoDB filter document. Extended JSON values are supported where the remote driver supports them.",
        },
        projection: {
          type: "object",
          description: "Optional projection document for find or findOne.",
        },
        sort: {
          type: "object",
          description: "Optional sort document for find.",
        },
        pipeline: {
          type: "array",
          maxItems: 20,
          items: { type: "object" },
          description: "Aggregation pipeline; write-like stages are rejected and a bounded limit is appended.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum number of returned documents or names. Defaults to 50.",
        },
        skip: {
          type: "integer",
          minimum: 0,
          maximum: 100000,
          description: "Number of matching documents or sorted names to skip for find, listDatabases, or listCollections.",
        },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_TIMEOUT_MS, MAX_MONGODB_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_prepare_write",
    description:
      "Prepare a bounded, structured MongoDB document mutation without changing data. Writes are disabled unless the selected instance explicitly enables MongoDB mutations and allowlists the database and collection. The returned mutationId and planHash are required for commit or rollback.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operation", "collection"],
      properties: {
        operation: {
          type: "string",
          enum: ["insertOne", "updateOne", "updateMany", "softDeleteOne"],
          description: "Bounded document mutation operation.",
        },
        instanceId: instanceIdProperty,
        database: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Allowlisted database name; defaults to the selected instance profile.",
        },
        collection: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Allowlisted collection name.",
        },
        document: {
          type: "object",
          description: "Document for insertOne. It must contain an explicit _id.",
        },
        filter: {
          type: "object",
          description: "Document filter. updateOne and softDeleteOne require _id; updateMany requires _id.$in.",
        },
        update: {
          type: "object",
          description: "Only $set, $unset, and $inc are supported. Explicit array indexes require a filter guard for each indexed element; $set may append one complete immediate-tail element. Positional operators are rejected. Filters may use bounded $nin for absence checks.",
        },
        deletedField: {
          type: "string",
          maxLength: 128,
          description: "Field set by softDeleteOne; defaults to deletedAt.",
        },
        deletedValue: {
          type: "string",
          maxLength: 128,
          description: "Optional value for deletedField; defaults to the prepare timestamp.",
        },
        maxAffected: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          description: "Maximum documents allowed for updateMany.",
        },
        expectedCount: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          description: "Optional exact match count required at commit time.",
        },
        rollbackTtlMs: {
          type: "integer",
          minimum: 1,
          maximum: 604800000,
          description: "Rollback retention window, capped by the instance policy.",
        },
        purpose: {
          type: "string",
          maxLength: 500,
          description: "Human-readable reason for the mutation; it is stored only as redacted metadata.",
        },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_resolve_import",
    description: "Read-only recovery lookup in the original protected context. Requires explicit instance/database, original operationId/importId and the ordered import wire requestDigest. Returns only an exact existing intent and verified original preparation/rejection receipt. Missing, legacy, ambiguous or incomplete evidence stays unresolved. Never registers an intent/attempt, fences, changes protection, prepares or executes an import. Does not accept caller proof or reconstruct historical receipts.",
    inputSchema: {
      type: "object", additionalProperties: false,
      required: ["instanceId", "database", "originalOperationId", "importId", "requestDigest"],
      properties: {
        instanceId: { ...instanceIdProperty, minLength: 1 },
        database: { type: "string", minLength: 1, maxLength: 128 },
        originalOperationId: { type: "string", pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$" },
        importId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
        requestDigest: { type: "string", pattern: "^[a-f0-9]{64}$", description: "prepareRequestDigest(importPreparePayload(originalArgs)); transport fields excluded, BSON/document order preserved. A file SHA-256 is not interchangeable." },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_recover_operation",
    description: "Inspect or reconcile an exact protected MongoDB operation. mode=observe reads exact import preparation evidence without fencing or updating protection; unknown stays unresolved. mode=historical inspects original legacy bulk diagnostics and optionally verifies originalRequest against the keyed original intent, then reads exact remote chunk/plan evidence. Text logs and missing jobs cannot release protection. It never uploads or executes. Use the original intentId and protected context; never create a replacement job.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["instanceId", "database", "intentId"],
      properties: {
        instanceId: instanceIdProperty,
        database: { type: "string", minLength: 1, maxLength: 128 },
        intentId: { type: "string", pattern: "^[a-f0-9]{64}$" },
        mode: { type: "string", enum: ["inspect", "reconcile", "historical", "observe"], default: "inspect" },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_disposition",
    description: "For missing intentId and historical receipts use prepare_orphan_risk with exact originalOperationId/importId/requestDigest, originalRequest and replacementRequest (only importId may change). The independent /api/orphan-risk administrator workbench alone approves after fresh native verification. inspect_orphan_risk reads; consume_orphan_risk authorizes exactly one preparation, never business writes. Original remains unresolved/unknown, never proven not dispatched. A consumed/unknown followup cannot dispatch again. Review/quarantine an exact uncertain bulk or import intent, preserving its historical record. For field-scoped repairs use prepare_field_replacement_risk(original intentId); for a stale/reserved review use prepare_field_revision(previous riskPlanId). Both require NEW independent native human approval; never transfer old approval or expiry. All prior candidates must be durably retired and read back before the new child is admitted. Only derived original effects and business/array guards are allowed. Unrelated fields survive commit/rollback. observe_execution is read-only for an approved replacement: classifies exact bytes, serialization-only, real value/UUID/fact drift and observes exact retirement/child records without publishing, reserving or extending expiry. Absence never proves non-dispatch. For real current preimage drift use prepare_document_replacement_risk with the original intentId: independently review exact field differences and narrowed original effects, permanently retire managed original dispatch, and prepare one linked replacement after native human approval. No caller replacement payload is accepted. continue_execution prepares only, never executes. Strict continuation is unchanged. For ordinary document/transaction uncertain EXECUTE use prepare_document_execution_risk with the exact intentId (no import riskPlanId), then independent native human approval and continue_execution for one child plan with unchanged effects and exact preimages. For an uncertain import EXECUTE use prepare_execution_risk with its exact intentId and existing unique replacement riskPlanId. This creates a separate human-execution-risk-v1 review; inspect_execution_risk reads it. Only the independent /api/execution-risk workbench with fresh native verification can approve. continue_execution consumes that approval to reserve one immutable linked child plan (import children remain inside the SAME importId); it never executes documents, clears the original unknown, forges safe_terminal or creates another replacement import. Explicitly review UUID/prerequisite changes and confirm the returned child mutationId/planHash separately with the normal execute tool. A new unknown cannot auto-dispatch again. prepare_risk binds originalRequest and a replacementRequest with identical business effects; only preimage guards and explicit job association fields may change. inspect_risk presents known facts, missing evidence, caller reviewMemo and residual risks. Final risk approval is ONLY in the independent administrator workbench with fresh native owner verification; MCP cannot approve it. New human-risk-acceptance-v2 plans let the independent human administrator accept unknown historical and in-flight outcomes; no external migration receipt is required. After approval, create_replacement records managed original-job termination and creates/uploads the unique linked replacement. Historical outcome remains unknown. Import proposals preserve exact documents, order, collection and options; only importId changes. Import batch receipts and per-batch rollback boundaries are reviewed independently. Creation never executes business writes; imports use normal mutation confirmation, bulk sealing and execution use normal bulk tools and immutable plan confirmation. Human acceptance is never a proof of non-execution or global legacy credential revocation; legacy policy plans retain their original requirements.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["instanceId", "database", "mode"],
      oneOf: [
        { properties: { mode: { const: "prepare" } }, required: ["intentId", "originalRequest"] },
        { properties: { mode: { const: "inspect" } }, required: ["dispositionId"] },
        { properties: { mode: { const: "quarantine" } }, required: ["dispositionId", "reviewHash", "confirmation"] },
        { properties: { mode: { const: "admit_replacement" } }, required: ["dispositionId", "reviewHash"] },
        { properties: { mode: { const: "prepare_risk" } }, required: ["dispositionId", "reviewHash", "originalRequest", "replacementRequest"] },
        { properties: { mode: { const: "inspect_risk" } }, required: ["riskPlanId"] },
        { properties: { mode: { const: "create_replacement" } }, required: ["riskPlanId", "reviewHash"] },
        { properties: { mode: { const: "prepare_execution_risk" } }, required: ["intentId", "riskPlanId"] },
        { properties: { mode: { const: "prepare_document_execution_risk" } }, required: ["intentId"] },
        { properties: { mode: { const: "prepare_document_replacement_risk" } }, required: ["intentId"] },
        { properties: { mode: { const: "prepare_field_replacement_risk" } }, required: ["intentId"] },
        { properties: { mode: { const: "prepare_field_revision" } }, required: ["riskPlanId"] },
        { properties: { mode: { const: "inspect_execution_risk" } }, required: ["riskPlanId"] },
        { properties: { mode: { const: "observe_execution" } }, required: ["riskPlanId"] },
        { properties: { mode: { const: "continue_execution" } }, required: ["riskPlanId", "reviewHash"] },
        { properties: { mode: { const: "prepare_orphan_risk" } }, required: ["originalOperationId", "importId", "requestDigest", "originalRequest", "replacementRequest"] },
        { properties: { mode: { const: "inspect_orphan_risk" } }, required: ["riskPlanId"] },
        { properties: { mode: { const: "consume_orphan_risk" } }, required: ["riskPlanId", "reviewHash"] },
      ],
      properties: {
        instanceId: instanceIdProperty, database: { type: "string", minLength: 1, maxLength: 128 },
        mode: { type: "string", enum: ["prepare", "inspect", "quarantine", "admit_replacement", "prepare_risk", "inspect_risk", "create_replacement", "prepare_field_revision", "prepare_field_replacement_risk", "prepare_document_replacement_risk", "prepare_document_execution_risk", "prepare_execution_risk", "observe_execution", "inspect_execution_risk", "continue_execution", "prepare_orphan_risk", "inspect_orphan_risk", "consume_orphan_risk"] },
        originalOperationId: { type: "string", pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$" },
        importId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
        requestDigest: { type: "string", pattern: "^[a-f0-9]{64}$" },
        reviewMemo: { type: "string", maxLength: 4000, description: "Facts and remaining uncertainties for human review; caller statement, not trusted execution proof." },
        riskPlanId: { type: "string", pattern: "^[a-f0-9]{64}$" },
        intentId: { type: "string", pattern: "^[a-f0-9]{64}$" },
        dispositionId: { type: "string", pattern: "^[a-f0-9]{64}$" },
        reviewHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
        confirmation: { type: "string", enum: ["确认隔离原意图"] },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_prepare_collection",
    description: "Prepare explicit creation of one empty allowlisted ordinary MongoDB collection. Requires observable authenticated createCollection privilege and separate 确认执行 with the exact plan. No options, business indexes, automatic creation or drop rollback; the collection is retained to protect later business data.",
    inputSchema: { type: "object", additionalProperties: false, required: ["collection"], properties: {
      instanceId: instanceIdProperty, database: { type: "string", minLength: 1, maxLength: 128 },
      collection: { type: "string", minLength: 1, maxLength: 128 }, purpose: { type: "string", maxLength: 500 },
      rollbackTtlMs: { type: "integer", minimum: 1, maximum: 604800000 },
      timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
    } },
  },
  {
    name: "remote_debug_mongodb_prepare_index",
    description:
      "Prepare a bounded non-TTL MongoDB index create or drop operation without changing data. Business TTL indexes and TTL restoration are rejected because automatic document deletion cannot be rolled back. Index changes are compensating operations and require explicit commit confirmation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operation", "collection", "name"],
      properties: {
        operation: {
          type: "string",
          enum: ["createIndex", "dropIndex"],
          description: "Index migration operation.",
        },
        instanceId: instanceIdProperty,
        database: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Allowlisted database name; defaults to the selected instance profile.",
        },
        collection: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Allowlisted collection name.",
        },
        name: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_.-]{0,127}$",
          description: "Exact non-_id_ index name.",
        },
        key: {
          type: "object",
          description: "Index key document. Each direction must be 1 or -1.",
        },
        options: {
          type: "object",
          description: "Only unique and sparse options are supported. expireAfterSeconds is rejected; business TTL indexes are not supported.",
        },
        rollbackTtlMs: {
          type: "integer",
          minimum: 1,
          maximum: 604800000,
          description: "Rollback retention window, capped by the instance policy.",
        },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_prepare_transaction",
    description:
      "Prepare up to 20 bounded MongoDB document mutations in one same-database transaction without changing data. Each child operation keeps its before-image so the committed transaction can be rolled back atomically.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operations"],
      properties: {
        instanceId: instanceIdProperty,
        database: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Allowlisted database shared by every child operation.",
        },
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["operation", "collection"],
            properties: {
              operation: {
                type: "string",
                enum: ["insertOne", "updateOne", "updateMany", "softDeleteOne"],
              },
              collection: { type: "string", minLength: 1, maxLength: 128 },
              document: { type: "object" },
              filter: { type: "object" },
              update: { type: "object" },
              deletedField: { type: "string", maxLength: 128 },
              deletedValue: { type: "string", maxLength: 128 },
              maxAffected: { type: "integer", minimum: 1, maximum: 1000 },
              expectedCount: { type: "integer", minimum: 1, maximum: 1000 },
            },
          },
          description: "Each child must be an allowlisted bounded document mutation.",
        },
        rollbackTtlMs: {
          type: "integer",
          minimum: 1,
          maximum: 604800000,
        },
        purpose: { type: "string", maxLength: 500 },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_prepare_import",
    description:
      "Prepare an allowlisted bulk insert without writing data. Accepts up to 10000 documents / 4 MiB, automatically split into independent transactions of at most 2000 documents / 512 KiB. Reuse the exact importId and input to recover the same batch journals. Commit or roll back each returned mutationId and planHash using the existing mutation tools. Explicit _id values are required; existing documents are never overwritten. Atomicity is per batch, not per import.",
    inputSchema: {
      type: "object", additionalProperties: false,
      required: ["importId", "collection", "documents"],
      properties: {
        instanceId: instanceIdProperty,
        importId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", description: "Stable identifier for this input chunk; reuse with identical input when retrying prepare." },
        database: { type: "string", minLength: 1, maxLength: 128 },
        collection: { type: "string", minLength: 1, maxLength: 128 },
        documents: { type: "array", minItems: 1, maxItems: 10000, items: { type: "object", required: ["_id"] } },
        batchSize: { type: "integer", minimum: 1, maximum: 2000, description: "Document count per transaction, further capped by bytes and instance maxImportBatchDocuments." },
        rollbackTtlMs: { type: "integer", minimum: 1, maximum: 604800000 },
        purpose: { type: "string", maxLength: 500 },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_prepare_bulk_storage",
    description: "Prepare (without applying) a one-time initialization of the allowlisted bulk receipt collection, its expiry index, and the remote 0700 job-log directory. Review the returned scope, then commit it once with remote_debug_mongodb_execute_mutation and its mutationId, planHash, and 确认执行. Initialization records are retained and are not rollback-deleted.",
    inputSchema: {
      type: "object", additionalProperties: false, required: [],
      properties: {
        instanceId: instanceIdProperty,
        purpose: { type: "string", maxLength: 500 },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_prepare_bulk",
    description: "Upload one immutable chunk of a MongoDB bulk job. Use stable jobId and increasing chunkIndex; resend identical chunks to retry. Send an empty final chunk with endOfUpload=true to preflight all targets and create the fixed plan. Each unit is atomic and cannot be split. V1 supports explicit-id insertOne and expected-original-value updateOne using only $set/$unset/$inc. Bulk capability and every collection, including __remote_debug_bulk_receipts, must be enabled in instance policy.",
    inputSchema: {
      type: "object", additionalProperties: false,
      required: ["jobId", "chunkIndex", "units"],
      properties: {
        instanceId: instanceIdProperty,
        jobId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
        database: { type: "string", minLength: 1, maxLength: 128, description: "Must equal the instance's configured allowlisted default database." },
        chunkIndex: { type: "integer", minimum: 0, maximum: 9999 },
        chunkHash: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Optional SHA-256 of normalized chunk content; the agent calculates and returns it when omitted." },
        units: {
          type: "array", maxItems: 10000,
          items: {
            type: "object", additionalProperties: false, required: ["unitId", "operations"],
            properties: {
              unitId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$" },
              operations: {
                type: "array", minItems: 1, maxItems: 20,
                items: {
                  oneOf: [
                    {
                      type: "object", additionalProperties: false, required: ["operation", "collection", "document"],
                      properties: {
                        operation: { type: "string", enum: ["insertOne"] },
                        collection: { type: "string", minLength: 1, maxLength: 128 },
                        document: { type: "object", required: ["_id"], description: "Complete document with an explicit _id." },
                      },
                    },
                    {
                      type: "object", additionalProperties: false, required: ["operation", "collection", "id", "expected", "update"],
                      properties: {
                        operation: { type: "string", enum: ["updateOne"] },
                        collection: { type: "string", minLength: 1, maxLength: 128 },
                        id: { description: "Exact target _id as a string, safe integer, or Extended JSON ObjectId/Long." },
                        expected: {
                          type: "object", minProperties: 1,
                          description: "Map every changed path to {exists:false} or {exists:true,value:<original>}; this distinguishes a missing field from null.",
                          patternProperties: { "^[A-Za-z_][A-Za-z0-9_]*(?:\\.(?:[A-Za-z_][A-Za-z0-9_]*|0|[1-9][0-9]{0,4}))*$": { type: "object", required: ["exists"], properties: { exists: { type: "boolean" }, value: {} } } },
                          additionalProperties: false,
                        },
                        update: {
                          type: "object", minProperties: 1, maxProperties: 3, additionalProperties: false,
                          properties: { $set: { type: "object", minProperties: 1 }, $unset: { type: "object", minProperties: 1 }, $inc: { type: "object", minProperties: 1 } },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
        purpose: { type: "string", maxLength: 500 },
        rollbackTtlMs: { type: "integer", minimum: 1, maximum: 604800000 },
        endOfUpload: { type: "boolean", description: "Set true only on the final empty chunk after all numbered data chunks." },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_execute_bulk",
    description: "Start the already prepared immutable MongoDB bulk job in the instance worker. Requires exact jobId and planHash plus 确认执行. Returns after accepting the background task; it continues after the MCP client disconnects. Failures pause the task. Poll remote_debug_mongodb_get_bulk_job to track it.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["jobId", "planHash", "confirmation"],
      properties: {
        instanceId: instanceIdProperty,
        jobId: { type: "string", minLength: 1, maxLength: 64 },
        planHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
        confirmation: { type: "string", enum: ["确认执行"] },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_get_bulk_job",
    description: "Read progress and bounded, paginated post-commit verification differences for one bulk job. Does not read business before-images.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["jobId"],
      properties: {
        instanceId: instanceIdProperty,
        jobId: { type: "string", minLength: 1, maxLength: 64 },
        includeDifferences: { type: "boolean" },
        offset: { type: "integer", minimum: 0, maximum: 100000 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_TIMEOUT_MS, MAX_MONGODB_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_list_bulk_jobs",
    description: "List recent MongoDB bulk job summaries on an instance, including paused and restart-recovery jobs, without returning business snapshots.",
    inputSchema: {
      type: "object", additionalProperties: false, required: [],
      properties: {
        instanceId: instanceIdProperty,
        offset: { type: "integer", minimum: 0, maximum: 100000 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_TIMEOUT_MS, MAX_MONGODB_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_control_bulk_job",
    description: "Request pause or resume for the same fixed job plan. A pause stops new batch dispatch and lets in-flight transactions settle. Resume requires the matching planHash and is rejected while another job owns the instance lease.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["jobId", "planHash", "command"],
      properties: {
        instanceId: instanceIdProperty,
        jobId: { type: "string", minLength: 1, maxLength: 64 },
        planHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
        command: { type: "string", enum: ["pause", "resume"] },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_rollback_bulk_job",
    description: "Start rollback of the job's committed batches in reverse order after checking current documents still match this job's post-images. Requires exact jobId, planHash, and 确认回滚. Conflicts pause rollback; expired or missing logs make rollback unavailable.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["jobId", "planHash", "confirmation"],
      properties: {
        instanceId: instanceIdProperty,
        jobId: { type: "string", minLength: 1, maxLength: 64 },
        planHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
        confirmation: { type: "string", enum: ["确认回滚"] },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_execute_mutation",
    description:
      "Commit a prepared MongoDB document or index mutation. Requires the exact mutationId, planHash, and confirmation phrase 确认执行. Document mutations use a MongoDB transaction; index changes are verified compensating operations.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mutationId", "planHash", "confirmation"],
      properties: {
        instanceId: instanceIdProperty,
        mutationId: { type: "string", minLength: 1, maxLength: 128 },
        planHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
        confirmation: { type: "string", enum: ["确认执行"] },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_rollback_mutation",
    description:
      "Rollback a committed MongoDB mutation by its immutable journal. Requires the exact mutationId, planHash, and confirmation phrase 确认回滚. Rollback stops with a conflict if the target changed after commit.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["mutationId", "planHash", "confirmation"],
      properties: {
        instanceId: instanceIdProperty,
        mutationId: { type: "string", minLength: 1, maxLength: 128 },
        planHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
        confirmation: { type: "string", enum: ["确认回滚"] },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_mongodb_list_mutations",
    description:
      "List bounded MongoDB mutation journals on the selected instance without reading document before-images.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {
        instanceId: instanceIdProperty,
        status: {
          type: "string",
          enum: ["planned", "committed", "rolled_back", "commit_failed", "rollback_failed", "commit_started", "rollback_started", "commit_retryable", "rollback_retryable", "commit_unknown", "rollback_unknown"],
          description: "Optional journal status filter.",
        },
        timeoutMs: timeoutProperty(DEFAULT_MONGODB_MUTATION_TIMEOUT_MS, MAX_MONGODB_MUTATION_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_restart_instance",
    description:
      "Recover one explicitly selected Remote Debug Agent instance only when it is stopped or unhealthy. A running instance is left unchanged and transitional states are rejected. The caller owns retry limits.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["instanceId"],
      properties: {
        instanceId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Exact Remote Debug Agent instance id returned by remote_debug_list_instances.",
        },
      },
    },
  },
  {
    name: "remote_debug_update_memory",
    description:
      "Persist a verified, redacted operational note in one instance's local memory. Use only when the user explicitly asks to remember or update instance facts; this does not execute a remote command.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["topic", "summary", "facts"],
      properties: {
        topic: {
          type: "string",
          pattern: "^[a-z0-9][a-z0-9._-]{0,63}$",
          description: "Stable lowercase note key such as database or deployment.",
        },
        summary: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
          description: "Concise durable summary. Never include credentials or connection strings.",
        },
        facts: {
          type: "array",
          maxItems: 20,
          items: { type: "string", minLength: 1, maxLength: 512 },
          description: "Verified stable facts used by later diagnostics or approved-command drafts.",
        },
        instanceId: instanceIdProperty,
      },
    },
  },
  {
    name: "remote_debug_run_command",
    description:
      "Run a whitelisted read-only Linux diagnostic command through the local Remote Debug Agent.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cmd"],
      properties: {
        cmd: {
          type: "string",
          description:
            "Command such as 'netstat -tlnp', 'systemctl status nginx', or 'tail -n 100 /var/log/nginx/error.log'.",
        },
        instanceId: instanceIdProperty,
        timeoutMs: timeoutProperty(30_000, 120_000),
      },
    },
  },
  {
    name: "remote_debug_read_file",
    description:
      "Read a remote file under the common approved paths or the selected instance's configured source roots through SFTP path checks.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Absolute remote file path.",
        },
        instanceId: instanceIdProperty,
        timeoutMs: timeoutProperty(60_000, 300_000),
        maxBytes: {
          type: "integer",
          minimum: 1,
          maximum: DEFAULT_READ_MAX_BYTES,
          description: `Maximum bytes to return. Defaults to ${DEFAULT_READ_MAX_BYTES}.`,
        },
      },
    },
  },
  {
    name: "remote_debug_list_dir",
    description:
      "List a remote directory under the common approved paths or the selected instance's configured source roots through SFTP path checks.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Absolute remote directory path.",
        },
        instanceId: instanceIdProperty,
        timeoutMs: timeoutProperty(60_000, 300_000),
      },
    },
  },
  {
    name: "remote_debug_list_logs",
    description:
      "Discover bounded, categorized remote logs under approved system, nginx, application, and PM2 paths. Large directories use cursor pagination and unsupported compressed or binary files remain visible with a readability reason.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {
        instanceId: instanceIdProperty,
        category: {
          type: "string",
          enum: ["all", "system", "nginx", "application", "pm2"],
          description: "Log category; defaults to all.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum log entries to return. Defaults to 200.",
        },
        cursor: {
          type: "string",
          maxLength: 4096,
          description: "Cursor returned by an earlier call for the same category.",
        },
        timeoutMs: timeoutProperty(60_000, 300_000),
      },
    },
  },
  {
    name: "remote_debug_list_log_archive_members",
    description:
      "List readable and non-readable members inside an approved .tar.gz or .tgz log archive without extracting it to the remote server.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Absolute remote .tar.gz or .tgz log archive path.",
        },
        prefix: {
          type: "string",
          maxLength: 512,
          description: "Optional safe relative member prefix.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 5000,
          description: "Maximum archive members to return. Defaults to 200.",
        },
        cursor: {
          type: "string",
          maxLength: 4096,
          description: "Cursor returned by an earlier archive-member listing call.",
        },
        instanceId: instanceIdProperty,
        timeoutMs: timeoutProperty(60_000, 300_000),
      },
    },
  },
  {
    name: "remote_debug_read_log",
    description:
      "Read the newest bounded lines from an approved plain or gzip log, or from a selected regular-file member of a .tar.gz/.tgz archive. Optional contains matching is line-based and case-insensitive by default.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Absolute remote log or log archive path.",
        },
        memberPath: {
          type: "string",
          maxLength: 4096,
          description: "Safe relative archive member path; required for tar.gz archives.",
        },
        tailLines: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description: "Maximum newest matching lines. Defaults to 200.",
        },
        maxBytes: {
          type: "integer",
          minimum: 1,
          maximum: DEFAULT_READ_MAX_BYTES,
          description: `Maximum UTF-8 output bytes. Defaults to ${DEFAULT_READ_MAX_BYTES}.`,
        },
        contains: {
          type: "string",
          maxLength: 256,
          description: "Optional plain-text substring to match in each log line.",
        },
        caseSensitive: {
          type: "boolean",
          description: "Whether contains matching is case-sensitive; defaults to false.",
        },
        instanceId: instanceIdProperty,
        timeoutMs: timeoutProperty(60_000, 300_000),
      },
    },
  },
  {
    name: "remote_debug_query_logs",
    description: "Query one mapped project's logs without filesystem-wide discovery. latest reads a bounded tail; search filters records on the server; files selects dated/named files; members lists an archive. gzip/tar.gz stream without extraction. Results include coverage and truncation; fileOffset and memberOffset page listings.",
    inputSchema: {
      type: "object", additionalProperties: false,
      oneOf: [{ required: ["projectId"], not: { required: ["path"] } }, { required: ["path"], not: { required: ["projectId"] } }],
      properties: {
        instanceId: instanceIdProperty,
        projectId: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,31}$" },
        path: { type: "string", description: "Exact approved file path, as an alternative to projectId." },
        mode: { type: "string", enum: ["latest", "search", "files", "members"], description: "Defaults to search when record filters are provided, otherwise latest; members lists archive members without extraction." },
        memberPrefix: { type: "string", maxLength: 512 },
        memberOffset: { type: "integer", minimum: 0, maximum: 5000 },
        date: { type: "string", description: "Filename date YYYY-MM-DD." },
        dateFrom: { type: "string" }, dateTo: { type: "string" },
        fileContains: { type: "string", maxLength: 256, description: "Literal filename fragment; narrow files before scanning records." },
        memberPath: { type: "string", maxLength: 4096 },
        memberContains: { type: "string", maxLength: 256, description: "Literal tar member name fragment, e.g. -error.log." },
        contains: { type: "string", maxLength: 256 }, caseSensitive: { type: "boolean" },
        route: { type: "string", description: "Exact JSON route path, including nested JSON messages." },
        method: { type: "string", maxLength: 16 }, level: { type: "string", maxLength: 16 },
        fromTime: { type: "string", description: "Inclusive ISO timestamp with explicit timezone." },
        toTime: { type: "string", description: "Inclusive ISO timestamp with explicit timezone." },
        limit: { type: "integer", minimum: 1, maximum: 2000 },
        maxBytes: { type: "integer", minimum: 1, maximum: 262144 },
        maxFiles: { type: "integer", minimum: 1, maximum: 50, description: "Defaults to 1 for latest and 10 for search/files." },
        fileOffset: { type: "integer", minimum: 0, maximum: 5000 },
        maxScanBytes: { type: "integer", minimum: 1, maximum: 268435456 },
        maxExpandedBytes: { type: "integer", minimum: 1, maximum: 2147483648 },
        timeoutMs: timeoutProperty(60000, 300000),
      },
    },
  },
  {
    name: "remote_debug_list_log_projects",
    description: "List persisted instance/project log directory mappings without contacting the remote servers.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "remote_debug_set_log_project",
    description: "Persist a local project-to-log-directory mapping for one instance. Use when the user authorizes configuring log mappings. Does not write to the remote server or expand approved path roots; subsequent project queries use it immediately.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["instanceId", "projectId"],
      properties: {
        instanceId: instanceIdProperty,
        projectId: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,31}$" },
        root: { type: "string" },
        directories: { type: "array", minItems: 1, maxItems: 8, items: { type: "string" } },
        remove: { type: "boolean", description: "Remove this explicit mapping." },
      },
    },
  },
  {
    name: "remote_debug_prepare_command_draft",
    description:
      "Create a one-time approved-command draft. This only generates commands; it never executes them. Call remote_debug_review_command_draft immediately before deciding whether human confirmation is required.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["purpose", "commands"],
      properties: {
        purpose: {
          type: "string",
          description: "Why these remote commands are needed.",
        },
        commands: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description: "Exact remote shell commands to show to the user for approval.",
        },
        instanceId: instanceIdProperty,
      },
    },
  },
  {
    name: "remote_debug_get_command_draft",
    description:
      "View a previously generated approved-command draft, including the exact command block and command hash.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["draftId"],
      properties: {
        draftId: {
          type: "string",
          description: "The draftId returned by remote_debug_prepare_command_draft.",
        },
        instanceId: instanceIdProperty,
      },
    },
  },
  {
    name: "remote_debug_review_command_draft",
    description:
      "Review a generated command draft with the local security policy and Codex safety reviewer. Automatically executes only when both approval flags are enabled, every command passes the existing read-only policy, and Codex returns an explicit low-risk approval; otherwise returns the full draft and violation points for human review.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["draftId"],
      properties: {
        draftId: {
          type: "string",
          description: "The draftId returned by remote_debug_prepare_command_draft.",
        },
        instanceId: instanceIdProperty,
        timeoutMs: timeoutProperty(DEFAULT_COMMAND_REVIEW_TIMEOUT_MS, MAX_COMMAND_REVIEW_TIMEOUT_MS),
      },
    },
  },
  {
    name: "remote_debug_execute_command_draft",
    description:
      "Execute a one-time approved-command draft only after the user explicitly chooses 使用命令. Requires the exact draftId, commandHash, and confirmation phrase.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["draftId", "commandHash", "confirmation"],
      properties: {
        draftId: {
          type: "string",
          description: "The draftId returned by remote_debug_prepare_command_draft.",
        },
        commandHash: {
          type: "string",
          description: "The commandHash returned by remote_debug_prepare_command_draft.",
        },
        confirmation: {
          type: "string",
          description: "Must exactly equal 使用命令.",
        },
        instanceId: instanceIdProperty,
        timeoutMs: timeoutProperty(300_000, 900_000),
      },
    },
  },
];

// A historical request is a candidate for keyed identity verification, never
// caller-supplied evidence or a new prepare/upload operation.
tools.find((tool) => tool.name === "remote_debug_mongodb_recover_operation").inputSchema.properties.originalRequest =
  structuredClone(tools.find((tool) => tool.name === "remote_debug_mongodb_prepare_bulk").inputSchema);
tools.find((tool) => tool.name === "remote_debug_mongodb_disposition").inputSchema.properties.originalRequest =
  { oneOf: ["remote_debug_mongodb_prepare_bulk", "remote_debug_mongodb_prepare_import"].map(name => structuredClone(tools.find(tool => tool.name === name).inputSchema)) };
tools.find((tool) => tool.name === "remote_debug_mongodb_disposition").inputSchema.properties.replacementRequest =
  { oneOf: ["remote_debug_mongodb_prepare_bulk", "remote_debug_mongodb_prepare_import"].map(name => structuredClone(tools.find(tool => tool.name === name).inputSchema)) };

const synchronousLogSchema = tools.find((tool) => tool.name === "remote_debug_query_logs").inputSchema;
tools.push({
  name: "remote_debug_start_log_query",
  description: "Start a resource-throttled background log search. Automatically scans all selected files and matching archive members in one pass per archive, across scan batches and beyond 2 GiB expanded content. Returns jobId promptly; poll get_log_query until terminal. Runs independently of the tool request; cancel explicitly. No extraction files. Query runtime and resource limits are separate from timeoutMs.",
  inputSchema: { type: "object", additionalProperties: false, oneOf: synchronousLogSchema.oneOf,
    properties: {
      ...Object.fromEntries(Object.entries(synchronousLogSchema.properties).filter(([key]) => !["mode", "maxFiles", "fileOffset", "memberOffset", "memberPrefix", "maxScanBytes", "maxExpandedBytes", "timeoutMs"].includes(key))),
      jobTimeoutMs: { type: "integer", minimum: 1000, maximum: 7200000, description: "Task deadline, default 30 minutes, maximum 120 minutes." },
      cpuPercent: { type: "integer", minimum: 1, maximum: 50, description: "Cooperative average CPU target as a percentage of one core; default 20." },
      readBytesPerSecond: { type: "integer", minimum: 65536, maximum: 16777216, description: "Remote source read rate; default 2 MiB/s." },
      processBytesPerSecond: { type: "integer", minimum: 65536, maximum: 33554432, description: "Expanded stream processing rate; default 4 MiB/s." },
      batchScanBytes: { type: "integer", minimum: 65536, maximum: 268435456, description: "Progress batch size, default 256 MiB. Does not stop or restart the stream." },
      stopAfterFile: { type: "string", maxLength: 4096, description: "Exact selected archive/file path. Stop after this file, before opening the next. Set in advance for a known date boundary." },
      timeoutMs: timeoutProperty(30000, 60000),
    } },
}, {
  name: "remote_debug_get_log_query",
  description: "Read progress, per-file completion receipts and retained evidence pages. scanComplete, countsAreComplete and evidenceComplete are separate; evidence pagination never recovers discarded matches. File receipts remain valid after whole-task cancellation and have independent fileOffset/fileLimit pagination. Continue polling through cancelling/stopping until terminal. Results expire after 30 minutes or earlier under retention capacity.",
  inputSchema: { type: "object", additionalProperties: false, required: ["jobId"], properties: {
    instanceId: instanceIdProperty, jobId: { type: "string", maxLength: 64 },
    offset: { type: "integer", minimum: 0, maximum: 2000 }, limit: { type: "integer", minimum: 1, maximum: 2000 },
    fileOffset: { type: "integer", minimum: 0, maximum: 5000 }, fileLimit: { type: "integer", minimum: 1, maximum: 500 },
    timeoutMs: timeoutProperty(30000, 60000),
  } },
}, {
  name: "remote_debug_control_log_query",
  description: "Pause/resume/cancel, stop_after_file, or narrow a background log query. stop_after_file finishes the current file, or a selected stopAfterFile supplied in advance, without opening the next. narrow accepts dateFrom/dateTo and can only shrink the dates for files not yet started; completed/current files and their counts are retained. Boundary/range changes wait for remote acknowledgement and invalid scopes fail explicitly. Pause expires after 5 minutes.",
  inputSchema: { type: "object", additionalProperties: false, required: ["jobId", "action"], properties: {
    instanceId: instanceIdProperty, jobId: { type: "string", maxLength: 64 },
    action: { type: "string", enum: ["pause", "resume", "cancel", "stop_after_file", "narrow"] },
    stopAfterFile: { type: "string", maxLength: 4096 }, dateFrom: { type: "string" }, dateTo: { type: "string" },
    timeoutMs: timeoutProperty(30000, 60000),
  } },
});

for (const tool of tools) {
  if (tool.name.startsWith("remote_debug_mongodb_")) tool.description += " Business ID/key values in results are opaque rda_ref_v1_ references. Reuse the complete reference in structured business-value arguments; the local wrapper restores its original BSON/EJSON type before validation. References are scoped to this MCP process and target database; never edit them, put them inside $oid, interpolate them into text/shell, or calculate chunkHash from them (omit chunkHash and use the agent's returned hash). After MCP restart, query again for fresh references.";
}

function validateLogJobArguments(name, args) {
  const schema = tools.find((tool) => tool.name === name).inputSchema;
  const invalid = (field) => { throw Object.assign(new Error(`invalid or unknown log task parameter: ${field}`), { code: "INVALID_LOG_JOB", statusCode: 400 }); };
  if (!args || typeof args !== "object" || Array.isArray(args)) invalid("arguments");
  for (const [key, value] of Object.entries(args)) {
    const rule = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
    if (!rule || value === null || value === undefined) invalid(key);
    if (rule.type === "integer" && (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum)) invalid(key);
    if (rule.type === "string" && (typeof value !== "string" || !value.trim() || rule.maxLength && value.length > rule.maxLength || rule.pattern && !new RegExp(rule.pattern).test(value))) invalid(key);
    if (rule.type === "boolean" && typeof value !== "boolean") invalid(key);
    if (rule.enum && !rule.enum.includes(value)) invalid(key);
  }
  for (const key of schema.required || []) if (!Object.hasOwn(args, key)) invalid(key);
  if (name === "remote_debug_start_log_query" && Boolean(args.path) === Boolean(args.projectId)) invalid("provide exactly one of projectId or path");
}

function parseEnvFile(contents) {
  const parsed = {};

  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex === -1) continue;

    const key = trimmed.slice(0, separatorIndex).trim();
    let value = trimmed.slice(separatorIndex + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
      if (line.includes("\"")) {
        value = value
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\t/g, "\t")
          .replace(/\\"/g, "\"");
      }
    } else {
      value = value.replace(/\s+#.*$/, "");
    }

    parsed[key] = value;
  }

  return parsed;
}

function readEnvFile(envPath) {
  if (!envPath || !fs.existsSync(envPath)) {
    return {};
  }

  return parseEnvFile(fs.readFileSync(envPath, "utf8"));
}

function loadDotEnv() {
  const dataDir = resolveDataDir(process.env);
  latestMigration = migrateLegacyData({
    legacyRoot: projectRoot,
    dataDir,
    env: process.env,
  });
  return readEnvFile(resolveConfigPath(process.env, dataDir));
}

function loadRemoteDebugEnv() {
  const env = { ...process.env };
  const dotEnv = loadDotEnv();

  for (const [key, value] of Object.entries(dotEnv)) {
    if (key.startsWith("REMOTE_DEBUG_")) {
      env[key] = value;
    }
  }

  return env;
}

function mergeEnvironment(...sources) {
  const merged = {};
  const keysByNormalizedName = new Map();

  for (const source of sources) {
    for (const [key, value] of Object.entries(source || {})) {
      if (value === undefined) {
        continue;
      }

      const normalizedKey = process.platform === "win32" ? key.toUpperCase() : key;
      const existingKey = keysByNormalizedName.get(normalizedKey);
      if (existingKey && existingKey !== key) {
        delete merged[existingKey];
      }

      merged[key] = String(value);
      keysByNormalizedName.set(normalizedKey, key);
    }
  }

  return merged;
}

function parsePositivePort(value, fallback) {
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    const error = new Error(`REMOTE_DEBUG_AGENT_PORT must be a valid TCP port: ${value}`);
    error.code = "INVALID_AGENT_PORT";
    throw error;
  }

  return parsed;
}

function parseSshPort(value) {
  if (value === undefined || value === "") {
    return DEFAULT_SSH_PORT;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    const error = new Error(`REMOTE_DEBUG_PORT must be a valid TCP port: ${value}`);
    error.code = "INVALID_SSH_PORT";
    throw error;
  }

  return parsed;
}

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBooleanFlag(value) {
  if (value === undefined || value === "") {
    return false;
  }

  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function publicTargetFromEnv(env) {
  return {
    host: env.REMOTE_DEBUG_HOST || "",
    port: parseSshPort(env.REMOTE_DEBUG_PORT),
    username: env.REMOTE_DEBUG_USER || "",
  };
}

function publicSecurityConfig(env = {}, dataDir = resolveDataDir(env)) {
  const approvedMaxTimeoutMs = parsePositiveInt(
    env.REMOTE_DEBUG_APPROVED_EXECUTION_MAX_TIMEOUT_MS,
    MAX_APPROVED_EXECUTION_TIMEOUT_MS,
  );
  const approvedDefaultTimeoutMs = Math.min(
    parsePositiveInt(
      env.REMOTE_DEBUG_APPROVED_EXECUTION_TIMEOUT_MS,
      DEFAULT_APPROVED_EXECUTION_TIMEOUT_MS,
    ),
    approvedMaxTimeoutMs,
  );

  return {
    allowedPaths: DEFAULT_ALLOWED_PATHS,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    maxTimeoutMs: MAX_TIMEOUT_MS,
    defaultFileTimeoutMs: DEFAULT_FILE_TIMEOUT_MS,
    maxFileTimeoutMs: MAX_FILE_TIMEOUT_MS,
    defaultReadMaxBytes: DEFAULT_READ_MAX_BYTES,
    maxCommandOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
    approvedCommands: {
      enabled: parseBooleanFlag(env.REMOTE_DEBUG_APPROVED_COMMANDS),
      ttlMs: DEFAULT_APPROVED_COMMAND_TTL_MS,
      executionTimeoutMs: approvedDefaultTimeoutMs,
      maxExecutionTimeoutMs: approvedMaxTimeoutMs,
      maxCommandLength: MAX_APPROVED_COMMAND_LENGTH,
      maxCommands: MAX_APPROVED_COMMANDS,
    },
    commandReview: {
      configPath:
        env.REMOTE_DEBUG_COMMAND_REVIEW_CONFIG_PATH ||
        path.resolve(dataDir, ".remote-debug", "command-review.json"),
      autoExecuteEnabled: parseBooleanFlag(env.REMOTE_DEBUG_COMMAND_REVIEW_AUTO_EXECUTE),
      refresh: parseBooleanFlag(env.REMOTE_DEBUG_COMMAND_REVIEW_REFRESH),
      reviewTimeoutMs: 30_000,
      maxRetries: 1,
    },
  };
}

function fingerprintConfigFromEnv(env, dataDir, port) {
  return {
    agent: {
      host: "127.0.0.1",
      port,
    },
    ssh: {
      host: env.REMOTE_DEBUG_HOST || "",
      port: parseSshPort(env.REMOTE_DEBUG_PORT),
      username: env.REMOTE_DEBUG_USER || "",
      privateKeyPath: env.REMOTE_DEBUG_PRIVATE_KEY_PATH || "",
      passphrase: env.REMOTE_DEBUG_PRIVATE_KEY_PASSPHRASE || "",
      readyTimeout: 10_000,
      hostKeyFingerprints: env.REMOTE_DEBUG_SSH_HOST_KEY_FINGERPRINTS ? JSON.parse(env.REMOTE_DEBUG_SSH_HOST_KEY_FINGERPRINTS) : [],
    },
    security: publicSecurityConfig(env, dataDir),
    audit: {
      logPath:
        env.REMOTE_DEBUG_AUDIT_LOG ||
        path.resolve(dataDir, ".remote-debug", "audit", "remote-debug-agent.jsonl"),
    },
  };
}

function configFingerprintFromEnv(env, dataDir, port) {
  return createHash("sha256")
    .update(JSON.stringify(fingerprintConfigFromEnv(env, dataDir, port)))
    .digest("hex");
}

const credentialCache = new Map();

function agentSettings() {
  const env = loadRemoteDebugEnv();
  const dataDir = resolveDataDir(process.env);
  rememberConfiguredSecrets(env, dataDir);
  const configPath = resolveConfigPath(process.env, dataDir);
  const explicitUrl = env.REMOTE_DEBUG_AGENT_URL || "";
  const port = parsePositivePort(env.REMOTE_DEBUG_AGENT_PORT, DEFAULT_AGENT_PORT);
  const agentUrl = localAuth.validateAgentUrl(explicitUrl || `http://127.0.0.1:${port}`).href.replace(/\/$/, "");
  const authFile = localAuth.resolveAuthFile(dataDir, env);
  const credentialKey = `${Boolean(explicitUrl)}:${authFile}`;
  if (!credentialCache.has(credentialKey)) {
    credentialCache.set(credentialKey, explicitUrl ? localAuth.readAuthToken(authFile) : localAuth.ensureAuthToken(authFile));
  }
  const authToken = credentialCache.get(credentialKey);
  outputGuard.remember(authToken);
  const explicitAgentDir = env.REMOTE_DEBUG_AGENT_DIR || "";
  const runtime = readRuntimeManifest(__dirname);
  if (!explicitUrl && !explicitAgentDir && !runtime.manifest) {
    const error = new Error(
      `Bundled Remote Debug Agent runtime was not found: ${runtime.manifestPath}`,
    );
    error.code = "BUNDLED_AGENT_NOT_FOUND";
    error.payload = { manifestPath: runtime.manifestPath };
    throw error;
  }
  const agentDir = path.resolve(
    explicitAgentDir || path.resolve(__dirname, "runtime", "agent"),
  );
  const runtimeId = explicitAgentDir
    ? env.REMOTE_DEBUG_RUNTIME_ID || `development:${PLUGIN_VERSION}`
    : runtime.manifest?.runtimeId || `external:${PLUGIN_VERSION}`;
  const serverFile = explicitAgentDir
    ? "server.js"
    : runtime.manifest?.server || "server.cjs";
  const workerFile = explicitAgentDir
    ? "worker-entry.js"
    : runtime.manifest?.worker || "worker-entry.cjs";
  const statePath = path.resolve(dataDir, ".runtime", "agent-state.json");
  const runtimeDir = path.resolve(dataDir, "logs");
  const target = publicTargetFromEnv(env);
  const configFingerprint = configFingerprintFromEnv(env, dataDir, port);
  const managerFingerprint = createHash("sha256")
    .update(JSON.stringify({ runtimeId, agentUrl, port, explicitUrl, ...(env.REMOTE_DEBUG_OUTPUT_DIR ? { outputDirectory: env.REMOTE_DEBUG_OUTPUT_DIR } : {}) }))
    .digest("hex");

  return {
    env,
    authFile,
    authToken,
    dataDir,
    configPath,
    explicitUrl: Boolean(explicitUrl),
    agentUrl,
    port,
    preferredPort: port,
    target,
    configFingerprint,
    sourceFingerprint: managerFingerprint,
    runtimeId,
    agentDir,
    agentCwd: dataDir,
    serverPath: path.resolve(agentDir, serverFile),
    workerEntryPath: path.resolve(agentDir, workerFile),
    statePath,
    runtimeDir,
    logPath: path.resolve(runtimeDir, "mcp-error.log"),
  };
}

function agentSettingsWithPort(settings, port) {
  return {
    ...settings,
    agentUrl: `http://127.0.0.1:${port}`,
    port,
    configFingerprint: configFingerprintFromEnv(settings.env, settings.dataDir, port),
  };
}

async function appendPluginLog(settings, event) {
  try { event = businessPrivacy.scrubKnown(outputGuard.sanitize(event).value); }
  catch { event = { code: "OUTPUT_GUARD_BLOCKED", message: GUARD_BLOCKED.error.message }; }
  try {
    const report = environmentReport.recordRuntimeEvent(settings.dataDir, { agentUrl: settings.agentUrl, ...event },
      process.env.REMOTE_DEBUG_ENVIRONMENT_ATTEMPT_ID);
    if (report?.status === "failed") {
      await diagnosticDashboard.ensureDashboard(__dirname, settings.dataDir, report);
    }
  } catch (error) {
    safeDiagnostic("failed to update environment report", error.code || "REPORT_FAILED");
  }
  const entry = {
    time: new Date().toISOString(),
    component: "mcp-server",
    pluginVersion: PLUGIN_VERSION,
    projectRoot,
    mcpServerPath: __filename,
    pid: process.pid,
    agentUrl: settings.agentUrl,
    port: settings.port,
    agentDir: settings.agentDir,
    dataDir: settings.dataDir,
    runtimeId: settings.runtimeId,
    migration: latestMigration,
    explicitAgentUrl: settings.explicitUrl,
    ...event,
  };

  try {
    await fsp.mkdir(settings.runtimeDir, { recursive: true });
    await fsp.appendFile(settings.logPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (error) {
    safeDiagnostic("failed to write MCP runtime log", error);
  }
}

function fallbackLogSettings(error) {
  const dataDir = resolveDataDir(process.env);
  const runtimeDir = path.resolve(dataDir, "logs");

  return {
    agentUrl: "",
    port: null,
    agentDir: "",
    dataDir,
    explicitUrl: false,
    runtimeDir,
    logPath: path.resolve(runtimeDir, "mcp-error.log"),
    settingsError: {
      code: error?.code || "AGENT_SETTINGS_ERROR",
      message: error?.message || "failed to resolve Remote Debug Agent settings",
    },
  };
}

function logSettings() {
  try {
    return agentSettings();
  } catch (error) {
    return fallbackLogSettings(error);
  }
}

function toolArgumentSummary(name, args = {}) {
  if (name === "remote_debug_list_instances" || name === "remote_debug_get_capabilities") {
    return {};
  }

  if (name === "remote_debug_mongodb_query") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      operation: typeof args.operation === "string" ? args.operation.slice(0, 64) : undefined,
      database: typeof args.database === "string" ? args.database.slice(0, 128) : undefined,
      collection: typeof args.collection === "string" ? args.collection.slice(0, 128) : undefined,
      filterKeys: args.filter && typeof args.filter === "object" && !Array.isArray(args.filter)
        ? Object.keys(args.filter).slice(0, 50)
        : [],
      pipelineLength: Array.isArray(args.pipeline) ? args.pipeline.length : 0,
      limit: args.limit,
      skip: args.skip,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_mongodb_prepare_write") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      operation: typeof args.operation === "string" ? args.operation.slice(0, 64) : undefined,
      database: typeof args.database === "string" ? args.database.slice(0, 128) : undefined,
      collection: typeof args.collection === "string" ? args.collection.slice(0, 128) : undefined,
      filterKeys: args.filter && typeof args.filter === "object" && !Array.isArray(args.filter)
        ? Object.keys(args.filter).slice(0, 20)
        : [],
      documentKeys: args.document && typeof args.document === "object" && !Array.isArray(args.document)
        ? Object.keys(args.document).slice(0, 50)
        : [],
      updateKeys: args.update && typeof args.update === "object" && !Array.isArray(args.update)
        ? Object.keys(args.update).slice(0, 20)
        : [],
      maxAffected: args.maxAffected,
      expectedCount: args.expectedCount,
      rollbackTtlMs: args.rollbackTtlMs,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_mongodb_prepare_index") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      operation: typeof args.operation === "string" ? args.operation.slice(0, 64) : undefined,
      database: typeof args.database === "string" ? args.database.slice(0, 128) : undefined,
      collection: typeof args.collection === "string" ? args.collection.slice(0, 128) : undefined,
      name: typeof args.name === "string" ? args.name.slice(0, 128) : undefined,
      keyFields: args.key && typeof args.key === "object" && !Array.isArray(args.key)
        ? Object.keys(args.key).slice(0, 20)
        : [],
      optionKeys: args.options && typeof args.options === "object" && !Array.isArray(args.options)
        ? Object.keys(args.options).slice(0, 20)
        : [],
      rollbackTtlMs: args.rollbackTtlMs,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_mongodb_prepare_transaction") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      database: typeof args.database === "string" ? args.database.slice(0, 128) : undefined,
      operationCount: Array.isArray(args.operations) ? args.operations.length : undefined,
      collections: Array.isArray(args.operations)
        ? [...new Set(args.operations.map((item) => item?.collection).filter((item) => typeof item === "string"))].slice(0, 20)
        : [],
      rollbackTtlMs: args.rollbackTtlMs,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_mongodb_prepare_import") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      importId: typeof args.importId === "string" ? args.importId.slice(0, 64) : undefined,
      database: typeof args.database === "string" ? args.database.slice(0, 128) : undefined,
      collection: typeof args.collection === "string" ? args.collection.slice(0, 128) : undefined,
      documentCount: Array.isArray(args.documents) ? args.documents.length : undefined,
      batchSize: args.batchSize,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name.startsWith("remote_debug_mongodb_") && name.includes("_bulk")) {
    const units = Array.isArray(args.units) ? args.units : [];
    const operations = units.flatMap((unit) => Array.isArray(unit?.operations) ? unit.operations : []);
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      jobId: typeof args.jobId === "string" ? args.jobId.slice(0, 64) : undefined,
      planHash: typeof args.planHash === "string" ? args.planHash.slice(0, 64) : undefined,
      chunkIndex: args.chunkIndex,
      unitCount: units.length,
      operationCount: operations.length,
      collections: [...new Set(operations.map((item) => item?.collection).filter((item) => typeof item === "string"))].slice(0, 20),
      command: typeof args.command === "string" ? args.command.slice(0, 16) : undefined,
      includeDifferences: args.includeDifferences === true,
      offset: args.offset,
      limit: args.limit,
      endOfUpload: args.endOfUpload === true,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_mongodb_execute_mutation" || name === "remote_debug_mongodb_rollback_mutation") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      mutationId: typeof args.mutationId === "string" ? args.mutationId.slice(0, 128) : undefined,
      planHash: typeof args.planHash === "string" ? args.planHash.slice(0, 128) : undefined,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_mongodb_list_mutations") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      status: typeof args.status === "string" ? args.status.slice(0, 64) : undefined,
      timeoutMs: args.timeoutMs,
    };
  }

  if (["remote_debug_list_service_profiles", "remote_debug_set_service_profile", "remote_debug_inspect_service", "remote_debug_start_service"].includes(name)) {
    return { instanceId: args.instanceId, serviceId: args.serviceId, profileHash: args.profileHash };
  }

  if (name === "remote_debug_restart_instance") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
    };
  }

  if (name === "remote_debug_update_memory") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      topic: typeof args.topic === "string" ? args.topic.slice(0, 64) : undefined,
      factCount: Array.isArray(args.facts) ? args.facts.length : undefined,
    };
  }

  if (name === "remote_debug_run_command") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      cmd: typeof args.cmd === "string" ? args.cmd.slice(0, 256) : undefined,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_read_file") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      path: typeof args.path === "string" ? args.path.slice(0, 512) : undefined,
      maxBytes: args.maxBytes,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_list_dir") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      path: typeof args.path === "string" ? args.path.slice(0, 512) : undefined,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_list_logs") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      category: typeof args.category === "string" ? args.category.slice(0, 32) : undefined,
      limit: args.limit,
      hasCursor: typeof args.cursor === "string" && args.cursor.length > 0,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_list_log_archive_members") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      path: typeof args.path === "string" ? args.path.slice(0, 512) : undefined,
      prefix: typeof args.prefix === "string" ? args.prefix.slice(0, 128) : undefined,
      limit: args.limit,
      hasCursor: typeof args.cursor === "string" && args.cursor.length > 0,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_read_log") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      path: typeof args.path === "string" ? args.path.slice(0, 512) : undefined,
      memberPath: typeof args.memberPath === "string" ? args.memberPath.slice(0, 256) : undefined,
      tailLines: args.tailLines,
      maxBytes: args.maxBytes,
      contains: typeof args.contains === "string" ? args.contains.slice(0, 128) : undefined,
      caseSensitive: args.caseSensitive === true,
      timeoutMs: args.timeoutMs,
    };
  }

  if (name === "remote_debug_query_logs" || name === "remote_debug_start_log_query" || name === "remote_debug_set_log_project") {
    return { instanceId: args.instanceId, projectId: args.projectId, mode: args.mode,
      path: args.path, date: args.date, dateFrom: args.dateFrom, dateTo: args.dateTo,
      hasContains: Boolean(args.contains), route: args.route, limit: args.limit, maxFiles: args.maxFiles };
  }

  if (name === "remote_debug_get_log_query" || name === "remote_debug_control_log_query") {
    return { instanceId: args.instanceId, jobId: args.jobId, action: args.action, offset: args.offset, limit: args.limit };
  }

  if (name === "remote_debug_prepare_command_draft") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      purpose: typeof args.purpose === "string" ? args.purpose.slice(0, 256) : undefined,
      commandCount: Array.isArray(args.commands) ? args.commands.length : undefined,
    };
  }

  if (name === "remote_debug_get_command_draft") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      draftId: typeof args.draftId === "string" ? args.draftId.slice(0, 128) : undefined,
    };
  }

  if (name === "remote_debug_execute_command_draft") {
    return {
      instanceId: typeof args.instanceId === "string" ? args.instanceId.slice(0, 128) : undefined,
      draftId: typeof args.draftId === "string" ? args.draftId.slice(0, 128) : undefined,
      commandHash: typeof args.commandHash === "string" ? args.commandHash.slice(0, 128) : undefined,
      timeoutMs: args.timeoutMs,
    };
  }

  return {
    keys: Object.keys(args).slice(0, 20),
  };
}

async function logMcpLifecycle(code, message, event = {}) {
  const settings = logSettings();
  const details = {
    level: "info",
    code,
    message,
    settingsError: settings.settingsError,
    ...event,
  };

  await appendPluginLog(settings, details);
}

let outputFraming = "content-length";
const previewSessionId = randomUUID();
let previewSequence = 0;
const outputPreview = createOutputPreviewPublisher({
  send: async (settings, event) => {
    const result = await fetchAgentJson(settings, "/api/output-preview/records", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event), timeoutMs: 1500,
    });
    if (!result.response.ok || result.parsed.ok === false) throw new Error("OUTPUT_PREVIEW_UNAVAILABLE");
  },
});

function publishOutputPreview(body, context) {
  // The wire message is already serialized by the final guard. Never rebuild it
  // from upstream data or sanitize a second copy that could differ from stdout.
  try {
    const metadata = outputPreviewMetadata(outputGuard, {
      sessionId: previewSessionId, sourceSequence: ++previewSequence,
      operationId: context.operationId, requestId: typeof context.requestId === "string" && context.requestId.length > 128 ? null : context.requestId ?? null,
      toolName: tools.some((tool) => tool.name === context.toolName) ? context.toolName : "unknown",
      instanceId: context.instanceId ?? null, durationMs: Date.now() - context.startedAt,
    });
    outputPreview.publish(context.previewSettings || activeAgentSettings, { ...metadata, wireMessage: body.toString("utf8") });
  } catch { /* Telemetry cannot affect tool delivery or expose guard failures. */ }
}

function sendMessage(message, options) {
  const body = outputGuard.serialize(message, options);
  if (outputFraming === "json-line") {
    process.stdout.write(`${body.toString("utf8")}\n`);
  } else {
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  }
  if (options?.previewContext) publishOutputPreview(body, options.previewContext);
}

function sendResult(id, result, options) {
  sendMessage({ jsonrpc: "2.0", id, result }, options);
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function protocolVersionFor(params) {
  return typeof params?.protocolVersion === "string" && params.protocolVersion
    ? params.protocolVersion
    : DEFAULT_PROTOCOL_VERSION;
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const upstreamSignal = options.signal;
  const abortFromUpstream = () => {
    if (!controller.signal.aborted) {
      controller.abort(upstreamSignal.reason || new Error("request cancelled"));
    }
  };
  if (upstreamSignal?.aborted) abortFromUpstream();
  else upstreamSignal?.addEventListener("abort", abortFromUpstream, { once: true });
  const timer = setTimeout(() => {
    const error = new Error("request timeout");
    error.code = "FETCH_TIMEOUT";
    controller.abort(error);
  }, options.timeoutMs ?? PROBE_TIMEOUT_MS);

  try {
    const { timeoutMs: _timeoutMs, ...fetchOptions } = options;
    const response = await fetch(url, {
      ...fetchOptions,
      redirect: "error",
      signal: controller.signal,
    });
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body || []) {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) {
        controller.abort();
        throw Object.assign(new Error(GUARD_BLOCKED.error.message), { code: "OUTPUT_GUARD_BLOCKED" });
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    let parsed;

    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { ok: false, raw: text };
    }

    return { response, parsed };
  } finally {
    clearTimeout(timer);
    upstreamSignal?.removeEventListener("abort", abortFromUpstream);
  }
}

async function fetchAgentJson(settings, pathName, options = {}) {
  const origin = new URL(settings.agentUrl).origin;
  if (origin.startsWith("http:")) {
    const nonce = randomBytes(32).toString("hex");
    const health = await fetchJson(new URL("/health", settings.agentUrl), {
      headers: { "X-Remote-Debug-Challenge": nonce }, signal: options.signal, timeoutMs: options.timeoutMs,
    });
    localAuth.verifyHealthProof(settings.authToken, nonce, origin, health.parsed);
  }
  const result = await fetchJson(new URL(pathName, settings.agentUrl), {
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${settings.authToken}` },
  });
  if ([401, 403].includes(result.response.status) &&
      (!result.parsed.error?.code || result.parsed.error.code.startsWith("LOCAL_") || result.parsed.error.code === "AGENT_AUTH_UPGRADE_REQUIRED")) {
    throw localAuth.authError(result.parsed.error?.message || "Agent authentication failed", result.parsed.error?.code || "LOCAL_AUTH_INVALID", result.response.status);
  }
  return result;
}

function leasePayload() {
  return {
    clientId: leaseClientId,
    ttlMs: AGENT_LEASE_TTL_MS,
    source: "codex-plugin",
    pid: process.pid,
  };
}

async function renewAgentLease(settings, phase) {
  try {
    const { response, parsed } = await fetchAgentJson(settings, "/api/leases", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Remote-Debug-Source": "codex-plugin",
      },
      body: JSON.stringify(leasePayload()),
      timeoutMs: PROBE_TIMEOUT_MS,
    });

    if (!response.ok || parsed.ok === false) {
      throw new Error(parsed.error?.message || `lease request failed with HTTP ${response.status}`);
    }

    return true;
  } catch (error) {
    await appendPluginLog(settings, {
      level: "warn",
      code: "AGENT_LEASE_RENEW_FAILED",
      message: `Remote Debug Agent lease ${phase} failed: ${error.message}`,
    });
    return false;
  }
}

async function releaseAgentLease(lease = activeAgentLease) {
  if (!lease) {
    return;
  }

  if (lease.timer) {
    clearInterval(lease.timer);
  }

  if (!lease.settings.explicitUrl) {
    try {
      await fetchAgentJson(lease.settings, `/api/leases/${encodeURIComponent(leaseClientId)}`, {
        method: "DELETE",
        headers: {
          "X-Remote-Debug-Source": "codex-plugin",
        },
        timeoutMs: PROBE_TIMEOUT_MS,
      });
    } catch {
      // Lease expiry is the fallback when best-effort release is not delivered.
    }
  }

  if (activeAgentLease === lease) {
    activeAgentLease = null;
  }
}

async function syncAgentLease(settings) {
  if (settings.explicitUrl) {
    await releaseAgentLease();
    return;
  }

  const sameLease =
    activeAgentLease &&
    activeAgentLease.settings.agentUrl === settings.agentUrl &&
    activeAgentLease.settings.sourceFingerprint === settings.sourceFingerprint;

  if (!sameLease) {
    await releaseAgentLease();
    activeAgentLease = {
      settings,
      timer: null,
    };
    await renewAgentLease(settings, "registration");
    activeAgentLease.timer = setInterval(() => {
      renewAgentLease(settings, "heartbeat")
        .then((ok) => {
          if (!ok) {
            return recoverAgentLease(settings, "heartbeat");
          }
          return null;
        })
        .catch((error) => {
          safeDiagnostic("failed to recover Remote Debug Agent lease", error);
        });
    }, AGENT_LEASE_HEARTBEAT_MS);
    activeAgentLease.timer.unref?.();
    return;
  }

  await renewAgentLease(settings, "ensure");
}

async function activateAgentSettings(settings) {
  activeAgentSettings = settings;
  await syncAgentLease(settings);
  return settings;
}

function isConnectionRefused(error) {
  const code = error?.cause?.code || error?.code;
  return code === "ECONNREFUSED" || code === "ENOENT";
}

async function probeAgent(settings) {
  try {
    const nonce = randomBytes(32).toString("hex");
    const origin = new URL(settings.agentUrl).origin;
    const health = await fetchJson(new URL("/health", settings.agentUrl), { headers: { "X-Remote-Debug-Challenge": nonce } });
    if (health.parsed?.name !== "remote-debug-agent") return { kind: "occupied", response: health.response };
    if (health.parsed.localAuthentication !== true) throw localAuth.authError("stop the legacy Agent and reload the updated plugin; unauthenticated Agent reuse is disabled", "AGENT_AUTH_UPGRADE_REQUIRED", 409);
    if (origin.startsWith("http:")) localAuth.verifyHealthProof(settings.authToken, nonce, origin, health.parsed);
    const { response, parsed } = await fetchAgentJson(settings, "/status");
    if (parsed?.name === "remote-debug-agent") {
      return { kind: "agent", response, status: parsed };
    }

    return { kind: "occupied", response, status: parsed };
  } catch (error) {
    if (error.code?.startsWith("LOCAL_") || error.code === "AGENT_AUTH_UPGRADE_REQUIRED") throw error;
    if (isConnectionRefused(error)) {
      return { kind: "unreachable", error };
    }

    return { kind: "occupied", error };
  }
}

function agentStatusIsHealthy(status, settings) {
  const agentPort = status?.agent?.port;
  const portMatches = settings.explicitUrl || agentPort === undefined || agentPort === settings.port;
  const runtimeMatches =
    settings.explicitUrl || status?.agent?.runtimeId === settings.runtimeId;
  const capabilities = status?.capabilities || {};

  return Boolean(
    status?.name === "remote-debug-agent" &&
      status?.mode === "manager" &&
      status?.apiVersion === AGENT_API_VERSION &&
      capabilities.persistentSsh === true &&
      capabilities.operationDeadlines === true &&
      capabilities.cancellation === true &&
      capabilities.structuredHealth === true &&
      capabilities.localAuthentication === true &&
      runtimeMatches &&
      portMatches,
  );
}

function agentSourceMatches(settings, currentSettings) {
  return settings?.sourceFingerprint === currentSettings?.sourceFingerprint;
}

function statusSummary(status) {
  return {
    pid: status?.agent?.pid,
    port: status?.agent?.port,
    configFingerprint: status?.agent?.configFingerprint,
    runtimeId: status?.agent?.runtimeId,
    target: status?.target,
  };
}

function expectedSummary(settings) {
  return {
    port: settings.port,
    preferredPort: settings.preferredPort,
    configFingerprint: settings.configFingerprint,
    sourceFingerprint: settings.sourceFingerprint,
    runtimeId: settings.runtimeId,
    target: settings.target,
  };
}

async function logAgentConfigChanged(settings, status, previousSettings) {
  await appendPluginLog(settings, {
    level: "warn",
    code: "AGENT_CONFIG_CHANGED",
    message: "Remote Debug Agent configuration changed; restarting local agent.",
    previous: previousSettings ? expectedSummary(previousSettings) : undefined,
    actual: statusSummary(status),
    expected: expectedSummary(settings),
  });
}

async function stopStaleAgent(settings, status, currentSettings) {
  try {
    await stopConfirmedAgent(
      settings,
      status,
      "Stopping stale Remote Debug Agent after configuration change.",
    );
    return true;
  } catch (error) {
    await appendPluginLog(currentSettings, {
      level: "warn",
      code: error.code || "AGENT_RESTART_UNSAFE",
      message: `Skipping stale Remote Debug Agent stop: ${error.message}`,
      details: error.payload,
    });

    if (settings.port === currentSettings.port) {
      throw error;
    }

    return false;
  }
}

async function readState(settings) {
  try {
    return JSON.parse(await fsp.readFile(settings.statePath, "utf8"));
  } catch {
    return null;
  }
}

function execFileText(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true }, (error, stdout) => {
      resolve(error ? "" : stdout);
    });
  });
}

async function findListeningPid(port) {
  if (process.platform === "win32") {
    const output = await execFileText("netstat", ["-ano", "-p", "tcp"]);
    for (const line of output.split(/\r?\n/)) {
      if (!line.includes("LISTENING")) continue;

      const parts = line.trim().split(/\s+/);
      const localAddress = parts[1] || "";
      const pid = Number.parseInt(parts[4], 10);
      if (localAddress.endsWith(`:${port}`) && Number.isInteger(pid)) {
        return pid;
      }
    }
  } else {
    const output = await execFileText("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
    const pid = Number.parseInt(output.trim().split(/\s+/)[0], 10);
    if (Number.isInteger(pid)) {
      return pid;
    }
  }

  return null;
}

async function stopConfirmedAgent(settings, status, reason = "Stopping unhealthy Remote Debug Agent before restart.") {
  const state = await readState(settings);
  const pid =
    status?.agent?.pid ||
    (state?.name === "remote-debug-agent" && state?.port === settings.port ? state.pid : null) ||
    (await findListeningPid(settings.port));

  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    const error = new Error("Remote Debug Agent is unhealthy, but no safe local pid was found to restart it.");
    error.code = "AGENT_RESTART_UNSAFE";
    error.payload = { agentUrl: settings.agentUrl, port: settings.port, status, state };
    throw error;
  }

  await appendPluginLog(settings, {
    level: "warn",
    code: "AGENT_RESTARTING",
    message: reason,
    pid,
  });
  process.kill(pid);

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const probe = await probeAgent(settings);
    if (probe.kind === "unreachable") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function agentStartLockPath(settings) {
  const hash = createHash("sha256")
    .update(JSON.stringify({
      agentUrl: settings.agentUrl,
      sourceFingerprint: settings.sourceFingerprint,
    }))
    .digest("hex");
  return path.resolve(settings.runtimeDir, `agent-start-${hash}.lock`);
}

async function readAgentStartLock(lockPath) {
  try {
    return JSON.parse(await fsp.readFile(lockPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    return {
      lockId: "",
      createdAt: null,
      readError: {
        code: error.code || "AGENT_START_LOCK_READ_ERROR",
        message: error.message,
      },
    };
  }
}

function summarizeAgentStartLock(lock) {
  if (!lock) {
    return null;
  }
  return {
    lockId: lock.lockId || "",
    mcpPid: Number.isInteger(lock.mcpPid) ? lock.mcpPid : null,
    agentUrl: lock.agentUrl || "",
    serverPath: lock.serverPath || "",
    reason: lock.reason || "",
    createdAt: lock.createdAt || null,
    readError: lock.readError || undefined,
  };
}

function agentStartLockAgeMs(lock) {
  const createdAtMs = Date.parse(lock?.createdAt || "");
  if (Number.isNaN(createdAtMs)) {
    return Number.POSITIVE_INFINITY;
  }
  return Date.now() - createdAtMs;
}

async function acquireAgentStartLock(settings, reason, startupAttemptId) {
  await fsp.mkdir(settings.runtimeDir, { recursive: true });
  const lockPath = agentStartLockPath(settings);
  const lock = {
    lockId: startupAttemptId,
    mcpPid: process.pid,
    agentUrl: settings.agentUrl,
    serverPath: settings.serverPath,
    reason,
    createdAt: new Date().toISOString(),
  };

  try {
    const handle = await fsp.open(lockPath, "wx");
    try {
      await handle.writeFile(`${JSON.stringify(lock, null, 2)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    await appendPluginLog(settings, {
      level: "info",
      code: "AGENT_START_LOCK_ACQUIRED",
      message: "Acquired Remote Debug Agent startup lock.",
      startupAttemptId,
      lockPath,
      lock: summarizeAgentStartLock(lock),
    });
    return { acquired: true, lockPath, lock };
  } catch (error) {
    if (error?.code !== "EEXIST") {
      await appendPluginLog(settings, {
        level: "error",
        code: "AGENT_START_LOCK_FAILED",
        message: `Remote Debug Agent startup lock could not be acquired: ${error.message}`,
        startupAttemptId,
        lockPath,
        details: {
          code: error.code || "AGENT_START_LOCK_ERROR",
          message: error.message,
        },
      });
      throw error;
    }

    const currentLock = await readAgentStartLock(lockPath);
    await appendPluginLog(settings, {
      level: "info",
      code: "AGENT_START_LOCK_WAITING",
      message: "Waiting for another MCP process to start Remote Debug Agent.",
      startupAttemptId,
      lockPath,
      lock: summarizeAgentStartLock(currentLock),
      lockAgeMs: agentStartLockAgeMs(currentLock),
    });
    return { acquired: false, lockPath, lock: currentLock };
  }
}

async function releaseAgentStartLock(settings, lockPath, startupAttemptId) {
  const currentLock = await readAgentStartLock(lockPath);
  if (currentLock?.lockId !== startupAttemptId) {
    return;
  }

  await fsp.rm(lockPath, { force: true });
  await appendPluginLog(settings, {
    level: "info",
    code: "AGENT_START_LOCK_RELEASED",
    message: "Released Remote Debug Agent startup lock.",
    startupAttemptId,
    lockPath,
  });
}

async function markAgentStartLockStale(settings, lockPath, lock, startupAttemptId) {
  await fsp.rm(lockPath, { force: true });
  await appendPluginLog(settings, {
    level: "warn",
    code: "AGENT_START_LOCK_STALE",
    message: "Remote Debug Agent startup lock was stale and has been cleared.",
    startupAttemptId,
    lockPath,
    lock: summarizeAgentStartLock(lock),
    lockAgeMs: agentStartLockAgeMs(lock),
  });
}

async function logAgentReadyAfterLockWait(settings, startupAttemptId, status) {
  await appendPluginLog(settings, {
    level: "info",
    code: "AGENT_READY",
    message: "Remote Debug Agent is ready after waiting for startup lock.",
    startupAttemptId,
    waitedForStartLock: true,
    pid: status?.agent?.pid,
  });
}

async function startAgent(settings, reason, startupAttemptId = randomUUID()) {
  if (!fs.existsSync(settings.serverPath)) {
    const error = new Error(`Remote Debug Agent server not found: ${settings.serverPath}`);
    error.code = settings.env.REMOTE_DEBUG_AGENT_DIR
      ? "AGENT_SERVER_NOT_FOUND"
      : "BUNDLED_AGENT_NOT_FOUND";
    error.payload = { agentDir: settings.agentDir, serverPath: settings.serverPath };
    throw error;
  }

  await appendPluginLog(settings, {
    level: "info",
    code: "AGENT_STARTING",
    message: reason,
    startupAttemptId,
    serverPath: settings.serverPath,
  });

  let child;
  try {
    child = spawn(process.execPath, [settings.serverPath], {
      cwd: settings.agentCwd,
      detached: true,
      env: mergeEnvironment(process.env, settings.env, {
        REMOTE_DEBUG_AGENT_PORT: String(settings.port),
        REMOTE_DEBUG_AUTH_FILE: settings.authFile,
        REMOTE_DEBUG_AGENT_LIFETIME: "desktop",
        REMOTE_DEBUG_PROJECT_ROOT: settings.dataDir,
        REMOTE_DEBUG_OUTPUT_DIR: settings.env.REMOTE_DEBUG_OUTPUT_DIR || path.resolve(
          fs.existsSync(path.join(projectRoot, "agent", "package.json")) && fs.existsSync(path.join(projectRoot, "plugins", "remote-debug-agent", "package.json")) ? projectRoot : settings.dataDir,
          "output",
        ),
        REMOTE_DEBUG_RUNTIME_ID: settings.runtimeId,
        REMOTE_DEBUG_WORKER_ENTRY_PATH: settings.workerEntryPath,
        REMOTE_DEBUG_AUDIT_LOG:
          settings.env.REMOTE_DEBUG_AUDIT_LOG ||
          path.resolve(
            settings.dataDir,
            ".remote-debug",
            "audit",
            "remote-debug-agent.jsonl",
          ),
      }),
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (error) {
    const wrapped = new Error(`Remote Debug Agent process could not be spawned: ${error.message}`);
    wrapped.code = "AGENT_SPAWN_FAILED";
    wrapped.payload = {
      serverPath: settings.serverPath,
      agentDir: settings.agentDir,
      spawnError: {
        code: error.code,
        message: error.message,
      },
    };
    await appendPluginLog(settings, {
      level: "error",
      code: wrapped.code,
      message: wrapped.message,
      startupAttemptId,
      details: wrapped.payload,
    });
    throw wrapped;
  }

  let agentReady = false;
  let spawnError = null;
  let childExit = null;

  child.once("error", (error) => {
    spawnError = {
      code: error.code,
      message: error.message,
    };
    appendPluginLog(settings, {
      level: "error",
      code: "AGENT_SPAWN_ERROR",
      message: `Remote Debug Agent process emitted an error: ${error.message}`,
      startupAttemptId,
      details: {
        serverPath: settings.serverPath,
        agentDir: settings.agentDir,
        error: spawnError,
      },
    }).catch((logError) => {
      safeDiagnostic("failed to write MCP spawn error log", logError);
    });
  });

  child.once("exit", (code, signal) => {
    childExit = {
      pid: child.pid,
      code,
      signal,
    };
    appendPluginLog(settings, {
      level: agentReady ? "warn" : "error",
      code: "AGENT_PROCESS_EXITED",
      message: agentReady
        ? "Remote Debug Agent process exited after readiness."
        : "Remote Debug Agent process exited before readiness.",
      startupAttemptId,
      details: childExit,
    }).catch((logError) => {
      safeDiagnostic("failed to write MCP process exit log", logError);
    });
  });

  child.unref();

  const deadline = Date.now() + START_TIMEOUT_MS;
  let lastProbe;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (spawnError || childExit) {
      break;
    }

    lastProbe = await probeAgent(settings);
    if (lastProbe.kind === "agent" && agentStatusIsHealthy(lastProbe.status, settings)) {
      agentReady = true;
      await appendPluginLog(settings, {
        level: "info",
        code: "AGENT_READY",
        message: "Remote Debug Agent is ready.",
        startupAttemptId,
        pid: lastProbe.status?.agent?.pid,
      });
      return;
    }
    if (lastProbe.kind === "occupied") {
      break;
    }
  }

  const state = await readState(settings);
  const error = new Error(`Remote Debug Agent did not become ready at ${settings.agentUrl}`);
  error.code = "AGENT_START_FAILED";
  error.payload = {
    agentUrl: settings.agentUrl,
    port: settings.port,
    lastProbe,
    spawnError,
    childExit,
    lastError: state?.lastError,
  };
  await appendPluginLog(settings, {
    level: "error",
    code: error.code,
    message: error.message,
    startupAttemptId,
    details: error.payload,
  });
  throw error;
}

async function startAgentWithLock(settings, reason) {
  const startupAttemptId = randomUUID();

  while (true) {
    const readyProbe = await probeAgent(settings);
    if (readyProbe.kind === "agent" && agentStatusIsHealthy(readyProbe.status, settings)) {
      await logAgentReadyAfterLockWait(settings, startupAttemptId, readyProbe.status);
      return;
    }

    const lockAttempt = await acquireAgentStartLock(settings, reason, startupAttemptId);
    if (lockAttempt.acquired) {
      try {
        const probeAfterLock = await probeAgent(settings);
        if (probeAfterLock.kind === "agent" && agentStatusIsHealthy(probeAfterLock.status, settings)) {
          await logAgentReadyAfterLockWait(settings, startupAttemptId, probeAfterLock.status);
          return;
        }
        await startAgent(settings, reason, startupAttemptId);
        return;
      } finally {
        await releaseAgentStartLock(settings, lockAttempt.lockPath, startupAttemptId);
      }
    }

    let currentLock = lockAttempt.lock;
    while (true) {
      await new Promise((resolve) => setTimeout(resolve, AGENT_START_LOCK_POLL_MS));

      const probe = await probeAgent(settings);
      if (probe.kind === "agent" && agentStatusIsHealthy(probe.status, settings)) {
        await logAgentReadyAfterLockWait(settings, startupAttemptId, probe.status);
        return;
      }

      currentLock = await readAgentStartLock(lockAttempt.lockPath);
      if (!currentLock) {
        break;
      }

      if (agentStartLockAgeMs(currentLock) > AGENT_START_LOCK_TTL_MS) {
        await markAgentStartLockStale(settings, lockAttempt.lockPath, currentLock, startupAttemptId);
        break;
      }
    }
  }
}

async function resolveFallbackAgentSettings(settings, initialProbe) {
  const attempted = [];
  const endPort = Math.min(65535, settings.port + FALLBACK_PORT_ATTEMPTS);

  await appendPluginLog(settings, {
    level: "warn",
    code: "AGENT_PORT_OCCUPIED",
    message: "Configured Remote Debug Agent port is occupied; looking for a fallback port.",
    details: {
      port: settings.port,
      agentUrl: settings.agentUrl,
      status: initialProbe.status,
      error: initialProbe.error?.message,
      fallbackStartPort: settings.port + 1,
      fallbackEndPort: endPort,
    },
  });

  for (let port = settings.port + 1; port <= endPort; port += 1) {
    const candidate = agentSettingsWithPort(settings, port);
    const probe = await probeAgent(candidate);

    if (probe.kind === "unreachable") {
      await appendPluginLog(candidate, {
        level: "info",
        code: "AGENT_FALLBACK_PORT_SELECTED",
        message: "Selected fallback Remote Debug Agent port.",
        preferredPort: settings.port,
        port,
      });
      return { settings: candidate, action: "start" };
    }

    if (probe.kind === "agent" && agentStatusIsHealthy(probe.status, candidate)) {
      await appendPluginLog(candidate, {
        level: "info",
        code: "AGENT_FALLBACK_REUSED",
        message: "Reusing healthy Remote Debug Agent on fallback port.",
        preferredPort: settings.port,
        port,
        pid: probe.status?.agent?.pid,
      });
      return { settings: candidate, action: "reuse" };
    }

    attempted.push({
      port,
      kind: probe.kind,
      statusName: probe.status?.name,
      error: probe.error?.message,
    });
  }

  const error = new Error(
    `Port ${settings.port} is occupied and no fallback Remote Debug Agent port is available.`,
  );
  error.code = "AGENT_PORT_OCCUPIED";
  error.payload = {
    agentUrl: settings.agentUrl,
    port: settings.port,
    status: initialProbe.status,
    error: initialProbe.error?.message,
    fallbackStartPort: settings.port + 1,
    fallbackEndPort: endPort,
    attempted,
  };
  await appendPluginLog(settings, {
    level: "error",
    code: error.code,
    message: error.message,
    details: error.payload,
  });
  throw error;
}

async function performEnsureAgentReady() {
  const settings = agentSettings();
  if (settings.explicitUrl) {
    const probe = await probeAgent(settings);
    if (!agentStatusIsHealthy(probe.status, settings)) {
      const error = new Error(
        `Remote Debug Agent at ${settings.agentUrl} does not implement the required V2 protocol.`,
      );
      error.code = probe.kind === "unreachable"
        ? "AGENT_UNAVAILABLE"
        : "AGENT_PROTOCOL_MISMATCH";
      error.payload = {
        agentUrl: settings.agentUrl,
        expectedApiVersion: AGENT_API_VERSION,
        actualApiVersion: probe.status?.apiVersion,
        status: probe.status,
      };
      throw error;
    }
    if (
      !activeAgentSettings ||
      activeAgentSettings.agentUrl !== settings.agentUrl ||
      activeAgentSettings.sourceFingerprint !== settings.sourceFingerprint
    ) {
      await appendPluginLog(settings, {
        level: "info",
        code: "AGENT_EXTERNAL_URL",
        message: "External Remote Debug Agent URL configured; skipping local restart management.",
      });
    }
    return activateAgentSettings(settings);
  }

  if (activeAgentSettings) {
    const activeProbe = await probeAgent(activeAgentSettings);
    const sameSource = agentSourceMatches(activeAgentSettings, settings);

    if (
      activeProbe.kind === "agent" &&
      sameSource &&
      agentStatusIsHealthy(activeProbe.status, activeAgentSettings)
    ) {
      return activateAgentSettings(activeAgentSettings);
    }

    if (activeProbe.kind === "agent") {
      const previousSettings = activeAgentSettings;
      if (!sameSource) {
        await logAgentConfigChanged(settings, activeProbe.status, previousSettings);
        await stopStaleAgent(previousSettings, activeProbe.status, settings);
        activeAgentSettings = null;
      } else {
        await appendPluginLog(previousSettings, {
          level: "warn",
          code: "AGENT_UNHEALTHY",
          message: "Fallback Remote Debug Agent responded but does not match the configured target.",
          status: activeProbe.status,
          expected: expectedSummary(previousSettings),
        });
        await stopConfirmedAgent(previousSettings, activeProbe.status);
        await startAgentWithLock(previousSettings, "Restarting unhealthy fallback Remote Debug Agent.");
        return activateAgentSettings(previousSettings);
      }
    } else {
      activeAgentSettings = null;
    }
  }

  const probe = await probeAgent(settings);
  if (probe.kind === "agent" && agentStatusIsHealthy(probe.status, settings)) {
    return activateAgentSettings(settings);
  }

  if (probe.kind === "agent") {
    if (probe.status?.agent?.configFingerprint !== settings.configFingerprint) {
      await logAgentConfigChanged(settings, probe.status, null);
      await stopStaleAgent(settings, probe.status, settings);
    } else {
      await appendPluginLog(settings, {
        level: "warn",
        code: "AGENT_UNHEALTHY",
        message: "Remote Debug Agent responded but does not match the configured target.",
        status: probe.status,
        expected: expectedSummary(settings),
      });
      await stopConfirmedAgent(settings, probe.status);
    }
    await startAgentWithLock(settings, "Restarting unhealthy Remote Debug Agent.");
    return activateAgentSettings(settings);
  }

  if (probe.kind === "unreachable") {
    await startAgentWithLock(settings, "Starting missing Remote Debug Agent.");
    return activateAgentSettings(settings);
  }

  const fallback = await resolveFallbackAgentSettings(settings, probe);
  if (fallback.action === "start") {
    await startAgentWithLock(fallback.settings, "Starting Remote Debug Agent on fallback port.");
  }
  return activateAgentSettings(fallback.settings);
}

let ensureAgentReadyPromise = null;

function ensureAgentReady() {
  if (!ensureAgentReadyPromise) {
    ensureAgentReadyPromise = performEnsureAgentReady().finally(() => {
      ensureAgentReadyPromise = null;
    });
  }

  return ensureAgentReadyPromise;
}

function recoverAgentLease(settings, phase) {
  if (settings.explicitUrl) {
    return Promise.resolve(null);
  }

  if (!activeAgentRecoveryPromise) {
    activeAgentRecoveryPromise = (async () => {
      await appendPluginLog(settings, {
        level: "info",
        code: "AGENT_LEASE_RECOVERY_STARTED",
        message: `Recovering Remote Debug Agent after lease ${phase} failure.`,
      });

      const recoveredSettings = await ensureAgentReady();
      await appendPluginLog(recoveredSettings, {
        level: "info",
        code: "AGENT_LEASE_RECOVERY_READY",
        message: "Remote Debug Agent recovered after lease failure.",
      });
      return recoveredSettings;
    })()
      .catch(async (error) => {
        await appendPluginLog(settings, {
          level: "error",
          code: "AGENT_LEASE_RECOVERY_FAILED",
          message: `Remote Debug Agent lease recovery failed: ${error.message}`,
          details: {
            code: error.code,
            payload: error.payload,
          },
        });
        throw error;
      })
      .finally(() => {
        activeAgentRecoveryPromise = null;
      });
  }

  return activeAgentRecoveryPromise;
}

function scheduleAgentPrewarm(trigger) {
  let settings;
  try {
    settings = agentSettings();
  } catch (error) {
    safeDiagnostic(`failed to resolve Remote Debug Agent settings during ${trigger}: ${error.message}`);
    const fallbackSettings = fallbackLogSettings(error);
    appendPluginLog(fallbackSettings, {
      level: "error",
      code: error.code || "AGENT_PREWARM_SETTINGS_FAILED",
      message: `Remote Debug Agent prewarm could not resolve settings during ${trigger}: ${error.message}`,
      details: fallbackSettings.settingsError,
    }).catch((logError) => {
      safeDiagnostic("failed to write MCP prewarm settings failure log", logError);
    });
    return;
  }

  if (settings.explicitUrl || ensureAgentReadyPromise) {
    return;
  }

  ensureAgentReady().catch((error) => {
    appendPluginLog(settings, {
      level: "error",
      code: error.code || "AGENT_PREWARM_FAILED",
      message: `Remote Debug Agent prewarm failed during ${trigger}: ${error.message}`,
      details: error.payload,
    }).catch((logError) => {
      safeDiagnostic("failed to write MCP prewarm failure log", logError);
    });
  });
}

async function requestAgent(pathName, payload, options = {}) {
  const operation = options.operation;
  if (operation?.signal.aborted) {
    throw operation.signal.reason;
  }
  if (operation && Date.now() >= operation.deadlineAt) {
    throw toolOperationError(
      operation,
      "OPERATION_DEADLINE_EXCEEDED",
      "operation deadline exceeded before contacting manager",
      "manager_connect",
    );
  }

  let settings;
  try {
    settings = await ensureAgentReady();
  } catch (error) {
    error.operationId ||= operation?.operationId;
    error.layer ||= "mcp";
    error.phase ||= "manager_connect";
    if (error.retriable === undefined) {
      error.retriable = error.code === "AGENT_UNAVAILABLE";
    }
    error.payload = {
      operationId: error.operationId,
      code: error.code || "AGENT_START_FAILED",
      layer: error.layer,
      phase: error.phase,
      retriable: error.retriable,
      ...(error.payload || {}),
    };
    throw error;
  }
  const method = options.method || "POST";
  if (operation) operation.previewSettings = settings;
  if (pathName.startsWith("/mongodb/") && operation?.toolName.startsWith("remote_debug_mongodb_")) {
    // Pin omitted defaults before resolving references. Refresh target identity on
    // every call so changing an instance/profile cannot redirect an old alias.
    const catalog = await fetchAgentJson(settings, "/api/instances", { method: "GET", signal: operation.signal,
      timeoutMs: Math.max(1, Math.min(5000, operation.deadlineAt - Date.now())) });
    const instanceId = payload?.instanceId || catalog.parsed.defaultInstanceId;
    const instance = catalog.parsed.instances?.find((item) => item.id === instanceId);
    if (!catalog.response.ok || !instance) throw Object.assign(new Error("Cannot establish the MongoDB business privacy target."), { code: "BUSINESS_PRIVACY_SCOPE_REQUIRED" });
    const database = payload?.database || instance.mongodb?.database;
    const scopeForDatabase = (name) => businessPrivacy.targetScope(new URL(settings.agentUrl).origin, instance, name);
    const scope = database ? scopeForDatabase(database) : undefined;
    operation.privacyRefs = await businessStorage.prepare(settings, payload, scope, operation.signal);
    for (const requestField of ["originalRequest", "replacementRequest"]) if (["/mongodb/operations/recover", "/mongodb/operations/disposition"].includes(pathName) && payload[requestField] !== undefined) {
      const candidate = payload[requestField];
      const importCandidate = pathName.endsWith("disposition") && isImportRequest(candidate);
      const allowed = tools.find((tool) => tool.name === (importCandidate ? "remote_debug_mongodb_prepare_import" : "remote_debug_mongodb_prepare_bulk")).inputSchema.properties;
      if (!(pathName.endsWith("disposition") ? ["prepare", "prepare_risk", "prepare_orphan_risk"].includes(payload.mode) : payload.mode === "historical") || !candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
          Object.keys(candidate).some((key) => !Object.hasOwn(allowed, key)) ||
          candidate.instanceId !== undefined && candidate.instanceId !== instanceId || candidate.database !== undefined && candidate.database !== database) {
        throw Object.assign(new Error("Historical recovery requires an exact original bulk request in the same target."), { code: "BUSINESS_OPERATION_DENIED" });
      }
      payload = { ...payload, [requestField]: (importCandidate ? importPreparePayload : bulkPreparePayload)({ ...candidate, instanceId, database }) };
    }
    payload = businessPrivacy.resolve(operation.toolName, payload, scope);
    const acceptsDatabase = tools.find((tool) => tool.name === operation.toolName)?.inputSchema.properties.database;
    payload = { ...payload, instanceId, ...(database && acceptsDatabase ? { database } : {}) };
    operation.privacyContext = { scope, scopeForDatabase, queryOperation: payload.operation, queryPipeline: payload.pipeline };
    if (pathName === "/mongodb/operations/recover") return businessStorage.recover(settings, payload, scope, operation);
    if (pathName === "/mongodb/operations/resolve-import") return businessStorage.resolveImport(settings, payload, scope, operation);
    if (pathName === "/mongodb/operations/disposition") return businessStorage.disposition(settings, payload, scope, operation);
    businessPrivacy.learnInput(operation.toolName, outputGuard.sanitize(payload).value, scope);
    operation.privacyInput = payload;
    operation.privacyIntent = await businessStorage.intent(settings, pathName, payload, scope, operation.privacyRefs, operation.signal);
    if (["complete", "prepared"].includes(operation.privacyIntent?.state)) return operation.privacyIntent.result;
    if (operation.privacyIntent?.prepare || operation.privacyIntent?.bulkPrepare || operation.privacyIntent?.importPrepare) {
      const prepared = await businessStorage.dispatchPrepare(settings, operation.privacyIntent, scope, payload, operation);
      if (prepared.ok !== true) throw Object.assign(new Error(prepared.error?.message || "MongoDB preparation failed"), prepared.error,
        { intentId: prepared.intentId || operation.privacyIntent.id });
      return prepared;
    }
    if (operation.privacyIntent && ["/mongodb/mutations/execute", "/mongodb/mutations/rollback"].includes(pathName)) {
      payload = { ...payload, _businessExecution: await businessStorage.bindExecution(settings, operation.privacyIntent, scope, operation) };
    }
  }
  let response;
  let parsed;

  try {
    const requestPayload = method === "GET"
      ? undefined
      : {
          ...(payload || {}),
          ...(operation
            ? { operationId: operation.operationId, deadlineAt: operation.deadlineAt }
            : {}),
        };
    const remainingMs = operation
      ? Math.max(1, operation.deadlineAt - Date.now())
      : payload?.timeoutMs || DEFAULT_TIMEOUT_MS;
    const result = await fetchAgentJson(settings, pathName, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Remote-Debug-Source": "codex-plugin",
        ...(operation ? { "X-Remote-Debug-Operation-Id": operation.operationId } : {}),
      },
      body: method === "GET" ? undefined : JSON.stringify(requestPayload),
      timeoutMs: remainingMs + 5_000,
      signal: operation?.signal,
    });
    response = result.response;
    parsed = result.parsed;
    if (operation?.privacyIntent && response.ok && parsed.ok !== false) await businessStorage.outcome(settings, operation.privacyIntent, operation.privacyContext.scope, parsed, operation.signal);
    if (operation) {
      const resolvedInstanceId = response.headers.get("X-Remote-Debug-Instance-Id");
      if (resolvedInstanceId) operation.instanceId = resolvedInstanceId;
    }
  } catch (error) {
    if (error.code === "OUTPUT_GUARD_BLOCKED") throw error;
    if (operation?.signal.aborted) {
      throw operation.signal.reason || toolOperationError(
        operation,
        "OPERATION_CANCELLED",
        "operation cancelled",
        "request",
        error,
      );
    }
    if (error?.code === "FETCH_TIMEOUT") {
      throw toolOperationError(
        operation,
        "OPERATION_DEADLINE_EXCEEDED",
        "operation deadline exceeded while waiting for manager response",
        "request",
        error,
      );
    }
    if (error.code?.startsWith("LOCAL_") || error.code === "AGENT_AUTH_UPGRADE_REQUIRED") {
      error.operationId ||= operation?.operationId;
      error.layer = "manager";
      error.phase = "authentication";
      throw error;
    }
    const wrapped = new Error(`Remote Debug Agent is unavailable at ${settings.agentUrl}: ${error.message}`);
    wrapped.code = "AGENT_UNAVAILABLE";
    wrapped.operationId = operation?.operationId;
    wrapped.layer = "mcp";
    wrapped.phase = "manager_connect";
    wrapped.retriable = true;
    wrapped.cause = error.message;
    wrapped.payload = {
      operationId: operation?.operationId,
      code: wrapped.code,
      layer: wrapped.layer,
      phase: wrapped.phase,
      retriable: true,
      cause: wrapped.cause,
      agentUrl: settings.agentUrl,
      port: settings.port,
    };
    throw wrapped;
  }

  if (!response.ok || parsed.ok === false) {
    const logsUnsupported = response.status === 404 && pathName.startsWith("/logs/");
    const message = parsed.error?.message || (logsUnsupported
      ? "the connected Remote Debug Agent does not support log tools; reinstall or restart the bundled plugin"
      : `agent request failed with HTTP ${response.status}`);
    const code = parsed.error?.code || (logsUnsupported ? "LOGS_UNSUPPORTED" : "AGENT_REQUEST_FAILED");
    const error = new Error(message);
    error.code = code;
    error.operationId = parsed.error?.operationId || operation?.operationId;
    error.layer = parsed.error?.layer;
    error.phase = parsed.error?.phase;
    error.retriable = parsed.error?.retriable;
    error.cause = parsed.error?.cause;
    if (parsed.error?.diagnostic) error.diagnostic = mutationDiagnostic(parsed.error.diagnostic);
    error.payload = {
      agentUrl: settings.agentUrl,
      port: settings.port,
      ...parsed,
    };
    throw error;
  }

  return parsed;
}

async function callAgent(pathName, payload, operation) {
  return requestAgent(pathName, payload, { operation });
}

async function getAgent(pathName, operation) {
  return requestAgent(pathName, undefined, { method: "GET", operation });
}

async function callTool(name, args, operation) {
  if (FINAL_RESULT_TOOLS.some((tool) => tool.name === name)) {
    // A final report may contain opaque business references. Preserve them as
    // opaque output, never restore their underlying values for file publication.
    return callFinalResultTool(name, args, {
      post: (route, input) => callAgent(route, input, operation),
      get: (route) => getAgent(route, operation),
      sanitize: (input) => businessPrivacy.scrubKnown(outputGuard.sanitize(input).value),
    });
  }
  if (name === "remote_debug_mongodb_resolve_import") {
    const fields = ["instanceId", "database", "originalOperationId", "importId", "requestDigest", "timeoutMs"];
    if (!args?.instanceId || !args.database || Object.keys(args).some(key => !fields.includes(key))) {
      throw Object.assign(new Error("Exact original import lookup fields and explicit target required."), { code: "BUSINESS_OPERATION_LOOKUP_INVALID" });
    }
    return callAgent("/mongodb/operations/resolve-import", args, operation);
  }
  if (name === "remote_debug_mongodb_recover_operation") {
    return callAgent("/mongodb/operations/recover", { instanceId: args?.instanceId, database: args?.database,
      intentId: args?.intentId, mode: args?.mode || "inspect", originalRequest: args?.originalRequest, timeoutMs: args?.timeoutMs }, operation);
  }
  if (name === "remote_debug_mongodb_disposition") {
    const common = ["instanceId", "database", "mode", "timeoutMs"];
    const byMode = { prepare: ["intentId", "originalRequest"], inspect: ["dispositionId"],
      quarantine: ["dispositionId", "reviewHash", "confirmation"], admit_replacement: ["dispositionId", "reviewHash"],
      prepare_risk: ["dispositionId", "reviewHash", "originalRequest", "replacementRequest"], inspect_risk: ["riskPlanId"], create_replacement: ["riskPlanId", "reviewHash"],
      prepare_field_revision: ["riskPlanId"], prepare_field_replacement_risk: ["intentId"], prepare_document_replacement_risk: ["intentId"], prepare_document_execution_risk: ["intentId"], prepare_execution_risk: ["intentId", "riskPlanId"], observe_execution: ["riskPlanId"], inspect_execution_risk: ["riskPlanId"], continue_execution: ["riskPlanId", "reviewHash"],
      prepare_orphan_risk: ["originalOperationId", "importId", "requestDigest", "originalRequest", "replacementRequest"],
      inspect_orphan_risk: ["riskPlanId"], consume_orphan_risk: ["riskPlanId", "reviewHash"] };
    const optional = ["prepare_risk", "prepare_orphan_risk"].includes(args?.mode) ? ["reviewMemo"] : [];
    const required = byMode[args?.mode];
    if (!required || !args.instanceId || !args.database || required.some(key => args[key] === undefined) ||
        Object.keys(args).some(key => ![...common, ...required, ...optional].includes(key))) {
      throw Object.assign(new Error("Explicit original target and mode-specific disposition fields are required."), { code: "BUSINESS_DISPOSITION_DENIED" });
    }
    return callAgent("/mongodb/operations/disposition", args, operation);
  }
  // References have meaning only in explicitly supported structured arguments.
  // In particular, never interpolate one into shell commands or file paths.
  if (!name?.startsWith("remote_debug_mongodb_")) businessPrivacy.resolve(name, args);
  if (["remote_debug_list_service_profiles", "remote_debug_set_service_profile", "remote_debug_inspect_service", "remote_debug_start_service"].includes(name)) {
    const allowed = name === "remote_debug_list_service_profiles" ? [] : name === "remote_debug_set_service_profile" ? ["instanceId", "serviceId", "profile", "remove"] : ["instanceId", "serviceId", "profileHash", "timeoutMs", ...(name === "remote_debug_start_service" ? ["confirmation"] : [])];
    if (Object.keys(args).some(key => !allowed.includes(key)) || (allowed.length && (typeof args.instanceId !== "string" || !args.instanceId))) throw Object.assign(new Error("Explicit instance and structured service arguments required"), { code: "SERVICE_INPUT_INVALID" });
    if (name === "remote_debug_list_service_profiles") return getAgent("/api/service-profiles", operation);
    if (name === "remote_debug_set_service_profile") return callAgent("/api/service-profiles", args, operation);
    return callAgent(`/services/${name === "remote_debug_start_service" ? "start" : "inspect"}`, args, operation);
  }
  if (name === "remote_debug_list_instances") {
    const result = await getAgent("/api/instances", operation);
    return result;
  }

  if (name === "remote_debug_get_capabilities") {
    return getAgent("/api/capabilities", operation);
  }

  if (name === "remote_debug_mongodb_query") {
    return callAgent("/mongodb/query", {
      instanceId: args?.instanceId,
      operation: args?.operation,
      database: args?.database,
      collection: args?.collection,
      filter: args?.filter,
      projection: args?.projection,
      sort: args?.sort,
      pipeline: args?.pipeline,
      limit: args?.limit,
      skip: args?.skip,
    }, operation);
  }

  if (name === "remote_debug_mongodb_prepare_write") {
    return callAgent("/mongodb/mutations/prepare", {
      instanceId: args?.instanceId,
      kind: "document",
      operation: args?.operation,
      database: args?.database,
      collection: args?.collection,
      document: args?.document,
      filter: args?.filter,
      update: args?.update,
      deletedField: args?.deletedField,
      deletedValue: args?.deletedValue,
      maxAffected: args?.maxAffected,
      expectedCount: args?.expectedCount,
      rollbackTtlMs: args?.rollbackTtlMs,
      purpose: args?.purpose,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_prepare_collection") {
    return callAgent("/mongodb/mutations/prepare", { instanceId: args?.instanceId, kind: "collection", operation: "createCollection",
      database: args?.database, collection: args?.collection, purpose: args?.purpose, rollbackTtlMs: args?.rollbackTtlMs, timeoutMs: args?.timeoutMs }, operation);
  }
  if (name === "remote_debug_mongodb_prepare_index") {
    return callAgent("/mongodb/mutations/prepare", {
      instanceId: args?.instanceId,
      kind: "index",
      operation: args?.operation,
      database: args?.database,
      collection: args?.collection,
      name: args?.name,
      key: args?.key,
      options: args?.options,
      rollbackTtlMs: args?.rollbackTtlMs,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_prepare_transaction") {
    return callAgent("/mongodb/mutations/prepare", {
      instanceId: args?.instanceId,
      kind: "transaction",
      database: args?.database,
      operations: args?.operations,
      rollbackTtlMs: args?.rollbackTtlMs,
      purpose: args?.purpose,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_prepare_import") {
    return callAgent("/mongodb/imports/prepare", {
      instanceId: args?.instanceId,
      importId: args?.importId,
      database: args?.database,
      collection: args?.collection,
      documents: args?.documents,
      batchSize: args?.batchSize,
      rollbackTtlMs: args?.rollbackTtlMs,
      purpose: args?.purpose,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (["remote_debug_prepare_sandbox_access", "remote_debug_configure_sandbox_access"].includes(name)) {
    const action = name === "remote_debug_prepare_sandbox_access" ? "prepare" : "execute";
    return callAgent(`/mongodb/sandbox/access/${action}`, args, operation);
  }
  if (name === "remote_debug_mongodb_prepare_bulk_storage") {
    return callAgent("/mongodb/bulk/storage/prepare", {
      instanceId: args?.instanceId,
      kind: "bulk_storage",
      purpose: args?.purpose,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }
  if (["remote_debug_get_sandbox", "remote_debug_export_sandbox_log", "remote_debug_prepare_sandbox_cleanup", "remote_debug_cleanup_sandbox"].includes(name)) {
    const route = { remote_debug_get_sandbox: "status", remote_debug_export_sandbox_log: "export", remote_debug_prepare_sandbox_cleanup: "prepare-cleanup", remote_debug_cleanup_sandbox: "cleanup" }[name];
    const local = args?.area === "local" && ["status", "export"].includes(route);
    return callAgent(local ? "/api/sandbox/local" : `/sandbox/${route}`, { instanceId: args?.instanceId, ...(local ? { action: route } : {}), jobId: args?.jobId, cleanupHash: args?.cleanupHash, confirmation: args?.confirmation, offset: args?.offset, limit: args?.limit, timeoutMs: args?.timeoutMs }, operation);
  }

  if (name === "remote_debug_mongodb_prepare_bulk") {
    return callAgent("/mongodb/bulk/prepare", bulkPreparePayload(args), operation);
  }

  if (name === "remote_debug_mongodb_execute_bulk") {
    return callAgent("/mongodb/bulk/execute", {
      instanceId: args?.instanceId,
      jobId: args?.jobId,
      planHash: args?.planHash,
      confirmation: args?.confirmation,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_get_bulk_job") {
    return callAgent("/mongodb/bulk/job", {
      instanceId: args?.instanceId,
      jobId: args?.jobId,
      includeDifferences: args?.includeDifferences,
      offset: args?.offset,
      limit: args?.limit,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_list_bulk_jobs") {
    return callAgent("/mongodb/bulk/jobs", {
      instanceId: args?.instanceId,
      offset: args?.offset,
      limit: args?.limit,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_control_bulk_job") {
    return callAgent("/mongodb/bulk/control", {
      instanceId: args?.instanceId,
      jobId: args?.jobId,
      planHash: args?.planHash,
      command: args?.command,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_rollback_bulk_job") {
    return callAgent("/mongodb/bulk/rollback", {
      instanceId: args?.instanceId,
      jobId: args?.jobId,
      planHash: args?.planHash,
      confirmation: args?.confirmation,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_execute_mutation") {
    return callAgent("/mongodb/mutations/execute", {
      instanceId: args?.instanceId,
      mutationId: args?.mutationId,
      planHash: args?.planHash,
      confirmation: args?.confirmation,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_rollback_mutation") {
    return callAgent("/mongodb/mutations/rollback", {
      instanceId: args?.instanceId,
      mutationId: args?.mutationId,
      planHash: args?.planHash,
      confirmation: args?.confirmation,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_mongodb_list_mutations") {
    return callAgent("/mongodb/mutations/list", {
      instanceId: args?.instanceId,
      status: args?.status,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_restart_instance") {
    return callAgent(`/api/instances/${encodeURIComponent(args.instanceId)}/restart`, {}, operation);
  }

  if (name === "remote_debug_update_memory") {
    return callAgent("/api/memory", {
      instanceId: args?.instanceId,
      topic: args?.topic,
      summary: args?.summary,
      facts: args?.facts,
    }, operation);
  }

  if (name === "remote_debug_run_command") {
    return callAgent("/run", {
      instanceId: args?.instanceId,
      cmd: args?.cmd,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_read_file") {
    return callAgent("/read-file", {
      instanceId: args?.instanceId,
      path: args?.path,
      maxBytes: args?.maxBytes,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_list_dir") {
    return callAgent("/list-dir", {
      instanceId: args?.instanceId,
      path: args?.path,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_list_logs") {
    return callAgent("/logs/list", {
      instanceId: args?.instanceId,
      category: args?.category,
      limit: args?.limit,
      cursor: args?.cursor,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_list_log_archive_members") {
    return callAgent("/logs/archive-members", {
      instanceId: args?.instanceId,
      path: args?.path,
      prefix: args?.prefix,
      limit: args?.limit,
      cursor: args?.cursor,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_read_log") {
    return callAgent("/logs/read", {
      instanceId: args?.instanceId,
      path: args?.path,
      memberPath: args?.memberPath,
      tailLines: args?.tailLines,
      maxBytes: args?.maxBytes,
      contains: args?.contains,
      caseSensitive: args?.caseSensitive,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_query_logs") return callAgent("/logs/query", args, operation);
  if (["remote_debug_start_log_query", "remote_debug_get_log_query", "remote_debug_control_log_query"].includes(name)) {
    validateLogJobArguments(name, args);
    const action = name === "remote_debug_start_log_query" ? "start" : name === "remote_debug_get_log_query" ? "get" : "control";
    return callAgent(`/logs/jobs/${action}`, args, operation);
  }
  if (name === "remote_debug_list_log_projects") return getAgent("/api/log-projects", operation);
  if (name === "remote_debug_set_log_project") return callAgent("/api/log-projects", args, operation);

  if (name === "remote_debug_prepare_command_draft") {
    return callAgent("/approved-command-drafts", {
      instanceId: args?.instanceId,
      purpose: args?.purpose,
      commands: args?.commands,
    }, operation);
  }

  if (name === "remote_debug_get_command_draft") {
    return callAgent("/approved-command-drafts/get", {
      instanceId: args?.instanceId,
      draftId: args?.draftId,
    }, operation);
  }

  if (name === "remote_debug_review_command_draft") {
    return callAgent("/approved-command-drafts/review", {
      instanceId: args?.instanceId,
      draftId: args?.draftId,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  if (name === "remote_debug_execute_command_draft") {
    return callAgent("/approved-command-drafts/execute", {
      instanceId: args?.instanceId,
      draftId: args?.draftId,
      commandHash: args?.commandHash,
      confirmation: args?.confirmation,
      timeoutMs: args?.timeoutMs,
    }, operation);
  }

  const error = new Error(`unknown tool: ${name}`);
  error.code = "UNKNOWN_TOOL";
  throw error;
}

async function handleRequest(message) {
  const { id, method, params } = message;

  if (method === "initialize") {
    const protocolVersion = protocolVersionFor(params);
    await logMcpLifecycle("MCP_INITIALIZE", "MCP initialize received.", {
      requestId: id,
      method,
      protocolVersion,
      clientName: params?.clientInfo?.name,
      clientVersion: params?.clientInfo?.version,
    });
    sendResult(id, {
      protocolVersion,
      capabilities: {
        resources: {},
        tools: {},
      },
      serverInfo: {
        name: "remote-debug-agent",
        version: PLUGIN_VERSION,
      },
    });
    scheduleAgentPrewarm("initialize");
    return;
  }

  if (method === "tools/list") {
    await logMcpLifecycle("MCP_TOOLS_LIST", "MCP tools/list received.", {
      requestId: id,
      method,
      toolNames: tools.map((tool) => tool.name),
      toolCount: tools.length,
    });
    sendResult(id, { tools }, { staticResult: true });
    scheduleAgentPrewarm("tools/list");
    return;
  }

  if (method === "resources/list") {
    await logMcpLifecycle("MCP_RESOURCES_LIST", "MCP resources/list received.", {
      requestId: id,
      method,
    });
    sendResult(id, { resources: [] });
    return;
  }

  if (method === "tools/call") {
    const startedAt = Date.now();
    const toolName = params?.name;
    const toolArguments = params?.arguments || {};
    const operation = createToolOperation(toolName, toolArguments);
    let releasePrivacy;
    Object.assign(operation, { startedAt, requestId: id, toolName, instanceId: typeof toolArguments.instanceId === "string" ? toolArguments.instanceId : null });
    inFlightToolCalls.set(id, operation);
    await logMcpLifecycle("MCP_TOOLS_CALL_STARTED", "MCP tools/call started.", {
      requestId: id,
      operationId: operation.operationId,
      method,
      toolName,
      arguments: toolArgumentSummary(toolName, toolArguments),
    });

    try {
      if (toolName?.startsWith("remote_debug_mongodb_")) releasePrivacy = await businessStorage.lock(operation.signal);
      const result = await callTool(toolName, toolArguments, operation);
      await logMcpLifecycle("MCP_TOOLS_CALL_COMPLETED", "MCP tools/call completed.", {
        requestId: id,
        operationId: operation.operationId,
        method,
        toolName,
        durationMs: Date.now() - startedAt,
        ok: true,
      });
      let guarded = outputGuard.toolResult(toolName, result, false, operation.privacyContext);
      if (operation.privacyContext) guarded = await businessStorage.finish(operation.previewSettings, guarded, operation.privacyContext, operation.privacyInput, operation.privacyIntent, operation.privacyRefs);
      sendResult(id, guarded, { previewContext: operation });
      if (operation.privacyContext) await businessStorage.published(operation.previewSettings, operation.privacyContext);
    } catch (error) {
      await logMcpLifecycle("MCP_TOOLS_CALL_FAILED", "MCP tools/call failed.", {
        requestId: id,
        operationId: operation.operationId,
        method,
        toolName,
        durationMs: Date.now() - startedAt,
        ok: false,
        error: {
          code: error.code || "TOOL_CALL_FAILED",
          message: error.message,
        },
      });
      sendResult(id, outputGuard.toolResult(toolName, {
        ok: false,
        error: {
          operationId: error.operationId || operation.operationId,
          code: error.code || "TOOL_CALL_FAILED",
          message: error.message,
          layer: error.layer,
          phase: error.phase,
          retriable: error.retriable,
          cause: error.cause,
          intentId: error.intentId || operation.privacyIntent?.id,
          ...(error.diagnostic ? { diagnostic: mutationDiagnostic(error.diagnostic) } : {}),
          ...(importReviewDiagnostic(error.inputDiagnostic) ? { inputDiagnostic: importReviewDiagnostic(error.inputDiagnostic) } : {}),
        },
        details: error.payload,
      }, true), { previewContext: operation });
    } finally {
      inFlightToolCalls.delete(id);
      releasePrivacy?.();
    }
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (id !== undefined) {
    sendError(id, -32601, `method not found: ${method}`);
  }
}

let inputBuffer = Buffer.alloc(0);

function dispatchMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    sendError(null, -32600, "Invalid JSON-RPC message");
    return;
  }
  if (message.method && message.id === undefined) {
    if (message.method === "notifications/cancelled") {
      cancelToolOperation(message.params?.requestId, message.params?.reason);
    }
    return;
  }

  handleRequest(message).catch((error) => {
    if (message.id !== undefined) {
      sendError(message.id, -32603, error.message);
    }
  });
}

function parseMessages() {
  while (true) {
    const bufferStart = inputBuffer.subarray(0, Math.min(inputBuffer.length, 32)).toString("utf8");
    if (!bufferStart.startsWith("Content-Length:")) {
      const lineEnd = inputBuffer.indexOf("\n");
      if (lineEnd === -1) {
        return;
      }

      const line = inputBuffer.subarray(0, lineEnd).toString("utf8").trim();
      inputBuffer = inputBuffer.subarray(lineEnd + 1);
      if (!line) {
        continue;
      }

      outputFraming = "json-line";
      dispatchMessage(JSON.parse(line));
      continue;
    }

    const headerEnd = inputBuffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      return;
    }

    const header = inputBuffer.subarray(0, headerEnd).toString("utf8");
    const contentLengthMatch = /^Content-Length:\s*(\d+)$/im.exec(header);
    if (!contentLengthMatch) {
      throw new Error("missing Content-Length header");
    }

    const contentLength = Number.parseInt(contentLengthMatch[1], 10);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + contentLength;
    if (inputBuffer.length < bodyEnd) {
      return;
    }

    const body = inputBuffer.subarray(bodyStart, bodyEnd).toString("utf8");
    inputBuffer = inputBuffer.subarray(bodyEnd);
    outputFraming = "content-length";
    dispatchMessage(JSON.parse(body));
  }
}

process.stdin.on("data", (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);
  try { parseMessages(); }
  catch {
    inputBuffer = Buffer.alloc(0);
    sendError(null, -32700, "Invalid JSON-RPC message");
  }
});

process.stdin.on("error", (error) => {
  safeDiagnostic(error);
});

process.stdin.on("close", () => {
  for (const [requestId] of inFlightToolCalls) {
    cancelToolOperation(requestId, "MCP stdin closed");
  }
  releaseAgentLease().catch((error) => {
    safeDiagnostic("failed to release Remote Debug Agent lease", error);
  });
});
