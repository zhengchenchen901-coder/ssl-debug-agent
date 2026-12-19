// 同一份纯校验逻辑也会发送到源端，不能依赖外部闭包。
export function orderContract(request, result) {
  function check(condition) {
    if (!condition) throw new Error("EXPORT_INVALID");
  }
  const exact = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj) &&
    JSON.stringify(Object.keys(obj).sort()) === JSON.stringify(keys.split(" "));
  const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const number = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
  check(exact(request, "after batch schema through type") && ["order-scenarios-export", "order-scenarios-preflight"].includes(request.type) &&
    request.schema === 3 && hash(request.batch) && number(request.after, 1, Date.now()) &&
    number(request.through, request.after + 1, Math.min(Date.now(), request.after + 31 * 86400000)));
  if (arguments.length === 1) return;
  check(exact(result, "after batch complete count rows schema scope stores through type") &&
    Object.keys(request).every(key => request[key] === result[key]) && result.complete === true &&
    hash(result.scope) && number(result.count, 0, 50000) && Array.isArray(result.rows) && result.rows.length === result.count);
  if (request.type === "order-scenarios-preflight") check(result.count === 0);
  const stats = result.stores;
  check(exact(stats, "currentOnly fallback historyOnly missing orphan paired registered") &&
    Object.values(stats).every(n => number(n, 0, 1024)) && stats.registered <= 512 && stats.paired > 0 &&
    stats.paired + stats.historyOnly + stats.currentOnly + stats.missing === stats.registered &&
    stats.fallback <= 2 * stats.paired);
  const tokens = new Set();
  for (const row of result.rows) {
    check(row && row.success === true && hash(row.token) && !tokens.has(row.token) &&
      number(row.created, request.after + 1, request.through));
    tokens.add(row.token);
    if (exact(row, "created success token unavailable")) {
      check(["origin", "fulfillment", "payment", "items", "adjustments", "amount"].includes(row.unavailable));
      continue;
    }
    check(exact(row, "created expected input success token") &&
      exact(row.input, "couponCents fulfillment guest lines mode quantity unitCents") &&
      exact(row.expected, "amountCents currency discountCents status"));
    const i = row.input, e = row.expected;
    check(i.guest === null && ["pickup", "delivery", "park"].includes(i.fulfillment) &&
      ["online", "offline"].includes(i.mode) && i.lines === 1 && number(i.quantity, 1, 500) &&
      number(i.unitCents, 1, 1000000) && number(i.couponCents, 0, 1000000) &&
      e.currency === "EUR" && ["0", "1"].includes(e.status) &&
      number(e.amountCents, 0, 100000000) && number(e.discountCents, 0, 1000000));
  }
}

export const exportErrors = Object.freeze({
  EXPORT_INVALID: 400, EXPORT_DENIED: 403, EXPORT_KEY: 503, EXPORT_POLICY_MISSING: 503, EXPORT_SCOPE: 503,
  EXPORT_DATABASE: 403, EXPORT_PRIVILEGES: 403,
  EXPORT_SNAPSHOT: 503, EXPORT_INDEX: 503, EXPORT_CLOCK: 503, EXPORT_BUDGET: 503,
  EXPORT_LIMIT: 413, EXPORT_INCOMPLETE: 502, EXPORT_UNAVAILABLE: 503,
});

export function safeExportCode(code) {
  return typeof code === "string" && Object.hasOwn(exportErrors, code) ? code : "EXPORT_UNAVAILABLE";
}
