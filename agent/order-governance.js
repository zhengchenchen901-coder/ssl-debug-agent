// 随只读执行器序列化，仅在源端实例化。禁止引用外层闭包或透传原始对象。
export function createOrderGovernance() {
  function cents(n, max) {
    if (typeof n !== "number") return null;
    const value = Math.round(n * 100);
    return n >= 0 && Math.abs(n * 100 - value) < 1e-6 && value <= max ? value : null;
  }
  // 结构预算包括袋、区域、商品和每个加料。超限只返回固定原因，绝不截断后当成完整订单。
  const breakdown = {
    payment: { missing: 0, multiple: 0, unsupported: 0 },
    items: { bags: 0, meals: 0, lines: 0, type: 0, quantity: 0, malformed: 0 },
  };
  function sanitize(o, base) {
    const skip = (unavailable, detail) => {
      if (detail) breakdown[unavailable][detail]++;
      return { ...base, unavailable };
    };
    if (o.currencyMismatch) return skip("amount");
    if (!["0", "1", "4"].includes(o.type)) return skip("fulfillment");
    const fulfillment = o.type === "0" ? "delivery" : o.type === "4" ? "park" : "pickup";
    if (o.channels !== 1) return skip("payment", o.channels > 1 ? "multiple" : "missing");
    const channel = o.channel === "stripe" ? "STRIPE" : o.channel === "cod" ? "COD" : o.channel;
    if (!(o.payment_type === "1" ? channel === "COD" :
        o.payment_type === "0" && ["STRIPE", "PAYPAL", "VIVA", "2PAYNOW"].includes(channel))) return skip("payment", "unsupported");

    let remaining = 128;
    const reject = (reason, detail) => { throw skip(reason, detail); };
    const money = (n, max = 100000000) => {
      const v = cents(n, max);
      if (v === null) reject("amount");
      return v;
    };
    const optional = n => n == null ? null : money(n);
    const zero = n => n == null ? 0 : money(n);
    const empty = list => list == null || (Array.isArray(list) && !list.length);
    function list(value, limit, detail) {
      if (value == null) return [];
      if (!Array.isArray(value) || value.length > limit || (remaining -= value.length) < 0) reject("items", detail);
      return value;
    }
    function object(value, detail) {
      if (!value || typeof value !== "object" || Array.isArray(value)) reject("items", detail);
      return value;
    }
    function items(group, parent) {
      object(group, "malformed");
      if (!empty(group.temp_dishs) || (parent && !empty(group.package_meals)) ||
          (parent === "set" && !empty(group.set_meals))) reject("items", "meals");
      const lines = [];
      function add(field, kind, type) {
        for (const d of list(group[field], 24, "lines")) {
          object(d, "malformed");
          if (d.dish_type !== type || (fulfillment === "park" && kind !== "park")) reject("items", "type");
          if (!Number.isSafeInteger(d.num) || d.num < 1 || d.num > 500) reject("items", "quantity");
          if (!empty(d.discounts) || d.old_price != null || d.is_points_redemption || d.is_return_dish ||
              d.is_dine_in_package || d.discount_reduced_fees || (parent && d.reduced_fees)) reject("adjustments");
          if ((kind !== "set" && !empty(d.origin_set_meal_areas)) ||
              (kind !== "package" && !empty(d.origin_package_meal_areas))) reject("items", "meals");
          const extras = list(d.condiment, 12, "malformed").map(c => {
            object(c, "malformed");
            if (c.num != null || c.quantity != null) reject("items", "quantity");
            return money(c.price, 1000000);
          });
          const areas = [];
          if (kind === "package" || kind === "set") {
            const field = kind === "package" ? "origin_package_meal_areas" : "origin_set_meal_areas";
            for (const area of list(d[field], 12, "meals")) {
              object(area, "meals");
              if (area.origin_is_points_redemption) reject("adjustments");
              areas.push({ feeCents: optional(area.origin_additional_fees), items: items(area, kind) });
            }
            if (!areas.length) reject("items", "meals");
          }
          if (d.total_condiment_price && !extras.length && !areas.length) reject("adjustments");
          lines.push({ kind, quantity: d.num, unitCents: money(d.origin_price, 1000000), extras, areas,
            extraTotalCents: optional(d.total_condiment_price), lineCents: optional(d.total_price_with_tax),
            reductionCents: zero(d.reduced_fees) });
        }
      }
      if (fulfillment === "park") add("dishs", "park", "4");
      else add(parent ? "dishes" : "dishs", "dish", "0");
      if (parent !== "set") add("set_meals", "set", "2");
      if (!parent) add("package_meals", "package", "1");
      if (!lines.length || lines.length > 24) reject("items", lines.length ? "lines" : "malformed");
      return lines;
    }
    try {
      const bags = list(o.bags, 8, "bags").map(bag => items(bag, null));
      if (!bags.length) return skip("items", "malformed");
      if (o.adjusted || !empty(o.discounts)) return skip("adjustments");
      let couponCents = 0;
      if (!empty(o.coupons)) {
        const c = Array.isArray(o.coupons) && o.coupons.length === 1 && o.coupons[0];
        if (!c || c.coupon_type !== "standard" || c.discount_type !== "1" ||
            !(couponCents = cents(c.discount_value, 1000000))) return skip("adjustments");
      }
      const expected = { amountCents: money(o.total_price_with_tax), discountCents: zero(o.total_coupon_price),
        currency: "EUR", status: o.payment_status };
      if (!couponCents && (expected.discountCents || bags.some(b => b.some(d => d.reductionCents)))) return skip("adjustments");
      const structure = { fulfillment, guest: null, channel, paymentCents: optional(o.paymentAmount),
        couponCents, deliveryCents: zero(o.total_delivery_fee_with_tax), serviceCents: zero(o.service_fee),
        vipCents: zero(o.vip_discount), bags };
      const row = { ...base, structure, expected };
      return Buffer.byteLength(JSON.stringify(row)) <= 16384 ? row : skip("items", "lines");
    } catch (error) {
      if (error && error.success === true && error.token === base.token) return error;
      throw error;
    }
  }

  // 只映射已知路径。数组先检查类型和长度，异常用布尔哨兵表示，游标不接收商品、支付原对象。
  const array = (path, limit, as, value) => ({ $cond: [
    { $isArray: path },
    { $cond: [{ $lte: [{ $size: path }, limit] }, { $map: { input: path, as, in: value } }, false] },
    { $cond: [{ $eq: [{ $ifNull: [path, null] }, null] }, [], false] },
  ] });
  const marked = path => array(path, 0, "unused", false);
  function numericFields(prefix, names) {
    const result = {};
    for (const name of names.split(" ")) {
      const path = prefix + "." + name;
      result[name] = { $cond: [{ $in: [{ $type: path }, ["int", "long", "double", "bool", "missing", "null"]] }, path, true] };
    }
    return result;
  }
  function projectedItems(prefix, parent) {
    const result = {};
    function add(name, kind) {
      const d = "$$item";
      const shape = { ...numericFields(d, "num origin_price old_price is_points_redemption is_return_dish is_dine_in_package discount_reduced_fees total_condiment_price reduced_fees total_price_with_tax"),
        dish_type: { $cond: [{ $in: [d + ".dish_type", ["0", "1", "2", "4"]] }, d + ".dish_type", false] },
        discounts: marked(d + ".discounts"),
        condiment: array(d + ".condiment", 12, "extra", numericFields("$$extra", "price num quantity")) };
      if (kind !== "set") shape.origin_set_meal_areas = marked(d + ".origin_set_meal_areas");
      if (kind !== "package") shape.origin_package_meal_areas = marked(d + ".origin_package_meal_areas");
      if (kind) {
        const key = kind === "package" ? "origin_package_meal_areas" : "origin_set_meal_areas";
        shape[key] = array(d + "." + key, 12, "area", {
          ...numericFields("$$area", "origin_additional_fees origin_is_points_redemption"), ...projectedItems("$$area", kind),
        });
      }
      result[name] = array(prefix + "." + name, 24, "item", shape);
    }
    add(parent ? "dishes" : "dishs");
    if (parent !== "set") add("set_meals", "set");
    else result.set_meals = marked(prefix + ".set_meals");
    if (!parent) add("package_meals", "package");
    else result.package_meals = marked(prefix + ".package_meals");
    result.temp_dishs = marked(prefix + ".temp_dishs");
    return result;
  }
  const enumValue = (path, allowed) => ({ $cond: [{ $in: [path, allowed] }, path, false] });
  const single = value => ({ $cond: [{ $isArray: "$payment_details" },
    { $cond: [{ $eq: [{ $size: "$payment_details" }, 1] },
      { $let: { vars: { detail: { $arrayElemAt: ["$payment_details", 0] } }, in: value } }, null] }, null] });
  const projection = {
    _id: 1, create_time: 1, status: 1, payment_status: 1, payment_type: enumValue("$payment_type", ["0", "1"]),
    type: enumValue("$type", ["0", "1", "4"]),
    ...numericFields("$$ROOT", "total_price_with_tax total_coupon_price total_delivery_fee_with_tax service_fee vip_discount"),
    coupons: array("$coupons", 1, "coupon", { discount_type: enumValue("$$coupon.discount_type", ["1"]),
      ...numericFields("$$coupon", "discount_value"), coupon_type: enumValue("$$coupon.coupon_type", ["standard"]) }),
    currencyMismatch: { $not: [{ $in: [{ $ifNull: ["$currency", "EUR"] }, ["EUR", "eur"]] }] },
    channels: { $cond: [{ $isArray: "$payment_details" }, { $size: "$payment_details" }, 0] },
    channel: single(enumValue("$$detail.type", ["COD", "cod", "STRIPE", "stripe", "PAYPAL", "VIVA", "2PAYNOW"])),
    paymentAmount: single(numericFields("$$detail", "amount").amount),
    adjusted: { $or: ["$balance_consume", "$tip", "$driverTip", "$bagFee", "$serviceCharge", "$ignore_money", "$total_use_discount_price"] },
    discounts: marked("$discounts"),
    bags: array("$bags", 8, "bag", projectedItems("$$bag", null)),
  };
  return { projection, sanitize, breakdown };
}
