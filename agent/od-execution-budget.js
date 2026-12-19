import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// 仅在 OD 专用入口使用。普通工具没有申请权，请求体也不能指定续期参数。
export const odRoute = "/mongodb/source-export/od-release-test";
const allowed = new Set(["order-scenarios-preflight"]);
export function odBudgetPolicy(tool) {
  if (!allowed.has(tool)) return null;
  return { incrementMs: 10000, maxExtensions: 3 };
}

// 仅在本机受保护的运行目录短暂保存空票据，绑定一次请求，防止仅靠 HTTP 标记申请。
function ticketPath(directory, nonce, request) {
  const digest = createHash("sha256").update(nonce).update(JSON.stringify(request)).digest("hex");
  return path.join(directory, "od-preflight-" + digest);
}

export function issueOdTicket(directory, request) {
  const nonce = randomBytes(32).toString("hex");
  const file = ticketPath(directory, nonce, request);
  fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  return { nonce, dispose: () => fs.rmSync(file, { force: true }) };
}

export function consumeOdTicket(directory, nonce, request) {
  if (typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce)) return false;
  try {
    const file = ticketPath(directory, nonce, request);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0 || Date.now() - stat.mtimeMs > 30000) return false;
    fs.unlinkSync(file);
    return true;
  } catch { return false; }
}

// 随固定执行器序列化。一个远端任务共享一个截止时间，预留检查、清理及最终交付均从同一份预算扣除。
export function createExecutionBudget(policy) {
  let deadline = Date.now() + 45000;
  let extensions = 0;
  function requestExtension() {
    if (!policy || extensions >= policy.maxExtensions) throw Error("EXPORT_BUDGET");
    extensions++;
    deadline += policy.incrementMs;
  }
  function remaining(reserve = 0) {
    const now = Date.now();
    while (deadline - now <= reserve) requestExtension();
    return Math.min(deadline - now - reserve, 10000);
  }
  return { remaining, used: () => extensions };
}
