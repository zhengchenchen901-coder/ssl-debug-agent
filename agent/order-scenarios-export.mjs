import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import auth from "../plugins/remote-debug-agent/local-auth.cjs";
import { resolveDataDir } from "../plugins/remote-debug-agent/runtime-support.js";
import { orderContract, safeExportCode } from "./order-export-contract.js";

async function main() {
  let request;
  try {
    if (process.argv.length !== 3 || process.argv[2].length > 512) throw Error();
    request = JSON.parse(process.argv[2]);
    orderContract(request);
  } catch { throw Error("EXPORT_INVALID"); }

  const dir = resolveDataDir();
  const token = auth.readAuthToken(auth.resolveAuthFile(dir));
  const { port, host } = JSON.parse(readFileSync(path.join(dir, ".runtime", "agent-state.json"), "utf8"));
  if (host !== "127.0.0.1" || !Number.isInteger(port) || port < 1 || port > 65535) throw Error();
  const origin = "http://127.0.0.1:" + port;
  const nonce = randomBytes(32).toString("hex");
  const health = await fetch(origin + "/health", { redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "X-Remote-Debug-Challenge": nonce } });
  const identity = await health.json();
  auth.verifyHealthProof(token, nonce, origin, identity);
  if (!health.ok || identity.mode !== "manager") throw Error();

  const response = await fetch(origin + "/mongodb/source-export", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(95000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (response.status === 404) throw Error("EXPORT_UNAVAILABLE");
  const size = Number(response.headers.get("content-length"));
  if (!size || size > 25 * 1024 * 1024) throw Error("EXPORT_LIMIT");
  const body = await response.json();
  if (!response.ok || body.ok !== true) throw Error(safeExportCode(body.error?.code));
  orderContract(request, body.result);
  const summary = request.type === "order-scenarios-preflight" ? { ready: true, stores: body.result.stores } : body.result;
  process.stdout.write(JSON.stringify(summary) + "\n");
}

main().catch(error => {
  process.stderr.write(safeExportCode(error?.message) + "\n");
  process.exitCode = 1;
});
