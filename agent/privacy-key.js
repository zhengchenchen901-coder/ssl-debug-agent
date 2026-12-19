import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import windowsPrivacy from "../plugins/remote-debug-agent/windows-privacy.cjs";

export function privacyError(code = "BUSINESS_STORAGE_UNAVAILABLE") {
  const messages = {
    BUSINESS_FIELD_SCOPE_UNSUPPORTED: "Original predicates, effects or BSON identities cannot be safely field-scoped. Strict protection remains; no new plan was created.",
    BUSINESS_EXECUTION_RISK_SNAPSHOT_CHANGED: "Current execution facts differ from the approved snapshot. Observe the same reservation; no identity or expiry was changed.",
    BUSINESS_EXECUTION_RISK_PREIMAGE_CHANGED: "Current documents differ from the original immutable preimages. No risk plan or business retry was authorized; original outcome remains unknown.",
    BUSINESS_EXECUTION_RISK_REMOTE_CONFLICT: "Original remote execution facts or reviewed prerequisites changed. No business retry was authorized.",
    BUSINESS_EXECUTION_RISK_REVIEW_TOO_LARGE: "The exact execution review exceeds the bounded review size. No business retry was authorized.",
    BUSINESS_EXECUTION_RISK_TARGET_CHANGED: "Execution review target prerequisites changed. No business retry was authorized.",
    BUSINESS_EXECUTION_RISK_REMOTE_BUSY: "The remote journal is busy. No lock was cleared and no business retry was authorized.",
  };
  return Object.assign(new Error(messages[code] || "Protected local storage is unavailable; no business operation was replayed."), { code, statusCode: 409, retriable: false });
}

// No file/environment fallback. The key never appears in argv, logs, or config.
// Linux deliberately fails closed until a native credential adapter exists.
export function loadPrivacyKey(directory, { platform = process.platform, run = execFileSync, existing = false } = {}) {
  if (platform === "win32") return windowsPrivacy.loadKey(directory, { existing, run });
  if (platform !== "darwin") throw privacyError("BUSINESS_KEYSTORE_UNSUPPORTED");
  const service = "com.remote-debug-agent.business-privacy.v1";
  const account = createHash("sha256").update(directory).digest("hex");
  const read = () => {
    const value = run("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 15000 }).trim();
    if (!/^[a-f0-9]{64}$/.test(value)) throw privacyError("BUSINESS_KEYSTORE_UNAVAILABLE");
    return Buffer.from(value, "hex");
  };
  try { return read(); } catch (error) {
    // errSecItemNotFound only. A locked/denied keychain must never trigger creation.
    if (existing || error.status !== 44) throw privacyError("BUSINESS_KEYSTORE_UNAVAILABLE");
  }
  const key = randomBytes(32);
  try {
    run("/usr/bin/security", ["-i"], { input: `add-generic-password -s ${service} -a ${account} -w ${key.toString("hex")}\n`, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 15000 });
    return read(); // Also handles a concurrent first creator without overwriting it.
  } catch { throw privacyError("BUSINESS_KEYSTORE_UNAVAILABLE"); }
  finally { key.fill(0); }
}
