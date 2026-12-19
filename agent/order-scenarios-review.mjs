import { createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { orderContract, safeExportCode } from "./order-export-contract.js";
import { callOrderSource } from "./order-scenarios-export.mjs";

// 只生成待审核的非密钥指纹。最终授权由源端管理员在受保护策略中明确设置。
export async function reviewOrders(ask, read = callOrderSource) {
  const request = Object.freeze({ type: "order-scenarios-discover", schema: 4 });
  const first = await read(request);
  orderContract(request, first);
  const { stores: s, candidates } = first;
  if (!s.paired) throw Error("EXPORT_SCOPE");
  if (candidates.some(([, zone]) => !zone)) throw Error("EXPORT_CLOCK");
  const reviewedScope = createHash("sha256").update(JSON.stringify(["order-review:v4", first.scope])).digest("hex");
  const code = reviewedScope.slice(0, 16);
  const summary = `default / yenneferbak　在册 ${s.registered} 成对 ${s.paired} 仅历史 ${s.historyOnly} 仅当前 ${s.currentOnly} 两表皆无 ${s.missing} 未在册 ${s.orphan}`;
  if (await ask(summary + "\n输入 OD 本地批准版本的 16 位范围核对码，其他输入取消　") !== code) throw Error("EXPORT_SCOPE");
  for (const [i, [ref, zone]] of candidates.entries()) {
    const answer = await ask(`${i + 1}/${s.paired}　${ref}　${zone}　已独立核实全历史时区？输入 y 确认本店，ALL 查看批量确认清单，其他输入取消　`);
    if (answer === "y") continue;
    if (answer !== "ALL") throw Error("EXPORT_CLOCK");

    // 批量确认覆盖整个快照，包含之前已逐店确认的门店。
    const zones = new Map();
    const lines = candidates.map(([id, tz], index) => {
      zones.set(tz, (zones.get(tz) ?? 0) + 1);
      return `${index + 1}/${s.paired}　${id}　${tz}`;
    });
    const totals = Array.from(zones, ([tz, count]) => `${tz}　${count} 家`);
    const preview = ["全部成对门店及候选时区", ...lines, "候选时区汇总", ...totals].join("\n");
    const token = `ALL ${s.paired}`;
    if (await ask(`已独立逐店核实全部 ${s.paired} 家的全历史时区？输入 ${token} 批量确认，其他输入取消　`, preview) !== token) {
      throw Error("EXPORT_CLOCK");
    }
    break;
  }
  if (await ask("确认全部范围、EUR、墙钟 ISO 和 UTC BSON Date，输入 REVIEW 复核　") !== "REVIEW") throw Error("EXPORT_DENIED");
  const latest = await read(request);
  orderContract(request, latest);
  if (!isDeepStrictEqual(first, latest)) throw Error("EXPORT_SCOPE");
  return { reviewedScope };
}

// 首次授权只生成有前置条件的局部变更，交给源端配置管理审批，不能覆盖已有非空许可。
export function firstGrantPatch({ reviewedScope }, migrateEmptyZones) {
  if (typeof reviewedScope !== "string" || !/^[a-f0-9]{64}$/.test(reviewedScope)) throw Error("EXPORT_INVALID");
  return [
    { op: "test", path: "/discovery", value: true },
    { op: "test", path: "/restaurants", value: [] },
    ...(migrateEmptyZones ? [
      { op: "test", path: "/historicalZones", value: {} },
      { op: "remove", path: "/historicalZones" },
    ] : []),
    { op: "replace", path: "/restaurants", value: { reviewedScope } },
  ];
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 2) throw Error("EXPORT_DENIED");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const value = await reviewOrders((prompt, preview) => {
      // 清单单独输出，避免终端编辑输入时反复重绘长提示。
      if (preview) process.stdout.write(preview + "\n");
      return terminal.question(prompt);
    });
    const mode = await terminal.question("仅首次授权。保留现有时区约束输入 KEEP，经批准迁移空时区占位输入 EMPTY，其他输入取消　");
    if (mode !== "KEEP" && mode !== "EMPTY") throw Error("EXPORT_DENIED");
    process.stdout.write("尚未授权。请由源端管理员独立审核，并通过受控配置管理原子应用以下 JSON Patch。\n" +
      JSON.stringify(firstGrantPatch(value, mode === "EMPTY")) + "\n");
  } finally { terminal.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
  process.stderr.write(safeExportCode(error?.message) + "　未生成范围，未更改授权。\n");
  process.exitCode = 1;
});
