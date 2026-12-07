import crypto from "crypto";
import { getUserByEmail, getUserById, normalizeEmail, setUserPlan } from "./authStore.js";
import { getEffectivePlanId } from "./plans.js";
import { requireAuth } from "./auth.js";
import { trackEvent } from "./analytics.js";

const BASE_PLANS = new Set(["starter", "pro", "agency"]);

const CYCLE_DAYS = { monthly: 35, yearly: 365, "3month": 90, "6month": 181 };

/*
  Whop hosted checkout links (the source of truth for "where to pay").
  These are the public plan links provided by the product owner. They can be
  overridden via WHOP_CHECKOUT_LINKS_JSON for safety without a code deploy.
*/
const DEFAULT_LINKS = {
  starter: {
    monthly: "https://whop.com/leadmoz/starter-d580",
    yearly: "https://whop.com/leadmoz/starter-yearly-8de0"
  },
  pro: {
    monthly: "https://whop.com/leadmoz/pro-8d07",
    yearly: "https://whop.com/leadmoz/pro-yearly-d782"
  },
  agency: {
    monthly: "https://whop.com/leadmoz/agency-d001",
    yearly: "https://whop.com/leadmoz/agency-yearly-d002"
  }
};

function parseLinks() {
  const raw = String(process.env.WHOP_CHECKOUT_LINKS_JSON || "").trim();
  if (!raw) return DEFAULT_LINKS;
  try {
    const parsed = JSON.parse(raw);
    const out = { ...DEFAULT_LINKS };
    for (const plan of Object.keys(DEFAULT_LINKS)) {
      const row = parsed?.[plan];
      if (!row || typeof row !== "object") continue;
      out[plan] = { ...DEFAULT_LINKS[plan] };
      for (const cycle of ["monthly", "yearly"]) {
        const url = String(row[cycle] || "").trim();
        if (/^https:\/\/[a-z0-9.-]*whop\.com\//i.test(url)) out[plan][cycle] = url;
      }
    }
    return out;
  } catch {
    return DEFAULT_LINKS;
  }
}

export function whopLinks() {
  return parseLinks();
}

export function whopLinkFor(plan, cycle) {
  const p = String(plan || "").toLowerCase();
  const c = String(cycle || "").toLowerCase() === "yearly" ? "yearly" : "monthly";
  const links = parseLinks();
  return links?.[p]?.[c] || "";
}

export function resolveWhopPlanCycle(plan, cycle) {
  const p = String(plan || "").toLowerCase();
  const c = String(cycle || "").toLowerCase() === "yearly" ? "yearly" : "monthly";
  if (!BASE_PLANS.has(p)) return null;
  if (!whopLinkFor(p, c)) return null;
  return { plan: p, cycle: c };
}

/*
  Build an attributed Whop checkout URL. We attach metadata so the webhook can
  map a completed payment back to the Leadmoz user deterministically.
  Signature verification on the webhook makes this metadata trustworthy.
*/
export function buildWhopCheckoutUrl({ plan, cycle, user, email }) {
  const resolved = resolveWhopPlanCycle(plan, cycle);
  if (!resolved) return "";
  const base = whopLinkFor(resolved.plan, resolved.cycle);
  const url = new URL(base);
  const addr = normalizeEmail(email || user?.email || "");
  if (addr) url.searchParams.set("email", addr);
  // Whop accepts metadata[...] on checkout links.
  url.searchParams.set("metadata[leadmoz_user_id]", String(user?.id || ""));
  url.searchParams.set("metadata[plan]", resolved.plan);
  url.searchParams.set("metadata[cycle]", resolved.cycle);
  url.searchParams.set("metadata[email]", addr);
  return url.toString();
}

/*
  Standard Webhooks verification (Whop default for dashboard webhooks).
  Signed content: "{webhook-id}.{webhook-timestamp}.{raw body}"
  Signature header: "v1,<base64>" (space-separated entries possible)
  Secret: the whsec_/ws_... value used as the literal HMAC key.
*/
function timingSafeEqualStr(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

export function verifyWhopSignature({ headers = {}, rawBody = "", secret = "" }) {
  if (!secret) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");

  // Standard Webhooks (current)
  const msgId = String(headers["webhook-id"] || "").trim();
  const msgTs = String(headers["webhook-timestamp"] || "").trim();
  const msgSig = String(headers["webhook-signature"] || "").trim();
  if (msgId && msgTs && msgSig) {
    const ts = Number(msgTs);
    if (!Number.isFinite(ts)) return false;
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - ts) > 5 * 60) return false;
    const signed = `${msgId}.${msgTs}.${body}`;
    const expected = crypto.createHmac("sha256", secret).update(signed).digest("base64");
    const candidates = msgSig.split(/\s+/).map((p) => p.trim()).filter(Boolean);
    for (const part of candidates) {
      const [ver, sig] = part.split(",", 2);
      if (ver === "v1" && sig && timingSafeEqualStr(sig, expected)) return true;
    }
    return false;
  }

  // Legacy x-whop-signature: t=...,v1=<hex>
  const legacy = String(headers["x-whop-signature"] || "").trim();
  if (legacy) {
    const tMatch = /(?:^|,|;)t=([^,;]+)/.exec(legacy);
    const vMatch = /(?:^|,|;)v1=([a-f0-9]+)/i.exec(legacy);
    if (!tMatch || !vMatch) return false;
    const ts = Number(tMatch[1]);
    if (!Number.isFinite(ts)) return false;
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - ts) > 5 * 60) return false;
    const expected = crypto.createHmac("sha256", secret).update(`${tMatch[1]}.${body}`).digest("hex");
    return timingSafeEqualStr(vMatch[1].toLowerCase(), expected.toLowerCase());
  }

  return false;
}

const processedEvents = new Set();
function rememberEvent(id) {
  if (!id) return;
  processedEvents.add(id);
  if (processedEvents.size > 5000) {
    const first = processedEvents.values().next().value;
    if (first) processedEvents.delete(first);
  }
}
function seenEvent(id) {
  return Boolean(id) && processedEvents.has(id);
}

function pick(obj, ...keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return v;
  }
  return "";
}

function resolveUser(data = {}, meta = {}) {
  const userId = String(pick(meta, "leadmoz_user_id", "user_id", "userId") || pick(data, "user_id", "userId") || "").trim();
  if (userId) {
    const byId = getUserById(userId);
    if (byId) return byId;
  }
  const email = normalizeEmail(
    pick(meta, "email") ||
    pick(data?.user, "email") ||
    pick(data, "email", "customer_email") ||
    pick(data?.billing_address, "email")
  );
  if (email) return getUserByEmail(email);
  return null;
}

function extractPlanCycle(data = {}, meta = {}) {
  // 1) Metadata we attached (most reliable)
  const metaPlan = String(pick(meta, "plan")).toLowerCase().trim();
  const metaCycle = String(pick(meta, "cycle")).toLowerCase().trim();
  const direct = resolveWhopPlanCycle(metaPlan, metaCycle || "monthly");
  if (direct) return { ...direct, source: "metadata" };

  // 2) Env mapping by Whop plan/product id (optional)
  const rawMap = String(process.env.WHOP_PLAN_MAP_JSON || "").trim();
  if (rawMap) {
    try {
      const map = JSON.parse(rawMap);
      const ids = [
        pick(data, "plan_id", "variant_id", "product_id"),
        pick(data?.plan, "id"),
        pick(data?.product, "id"),
        pick(data?.membership, "plan_id", "product_id")
      ].map((v) => String(v || "").trim()).filter(Boolean);
      for (const id of ids) {
        const hit = map[id];
        if (hit && typeof hit === "object") {
          const r = resolveWhopPlanCycle(hit.plan, hit.cycle || "monthly");
          if (r) return { ...r, source: "plan_map" };
        }
      }
    } catch {
      // ignore bad map
    }
  }

  // 3) Try to infer from a slug/route/name present in payload
  const hay = [
    pick(data, "plan_id"),
    pick(data, "variant_id"),
    pick(data?.plan, "id"),
    pick(data?.plan, "route"),
    pick(data?.plan, "slug"),
    pick(data?.product, "route"),
    pick(data?.product, "slug"),
    pick(data?.product, "title"),
    pick(data, "title")
  ].join(" ").toLowerCase();

  for (const plan of ["starter", "pro", "agency"]) {
    if (hay.includes(plan)) {
      const cycle = hay.includes("year") ? "yearly" : "monthly";
      const r = resolveWhopPlanCycle(plan, cycle);
      if (r) return { ...r, source: "inferred" };
    }
  }
  return null;
}

function isSuccessEvent(type) {
  const t = String(type || "").toLowerCase();
  return [
    "payment.succeeded",
    "payment.paid",
    "membership.activated",
    "membership.went_valid",
    "invoice.paid",
    "checkout.session.completed"
  ].includes(t);
}

function isDeactivationEvent(type) {
  const t = String(type || "").toLowerCase();
  return [
    "membership.deactivated",
    "membership.cancelled",
    "membership.canceled",
    "membership.went_invalid",
    "membership.expired"
  ].includes(t);
}

export function handleWhopEvent(event) {
  const type = String(event?.type || event?.action || "").trim().toLowerCase();
  const data = (event?.data && typeof event.data === "object") ? event.data : (event || {});
  const meta = (data?.metadata && typeof data.metadata === "object") ? data.metadata
    : (data?.custom_data && typeof data.custom_data === "object") ? data.custom_data
    : (event?.metadata && typeof event.metadata === "object") ? event.metadata
    : {};

  const eventId = String(event?.id || data?.id || "").trim();
  if (eventId && seenEvent(eventId)) {
    return { ok: true, ignored: true, reason: "duplicate_event", eventId, type };
  }

  if (isDeactivationEvent(type)) {
    // Only act if this clearly belongs to a Leadmoz user+plan we granted.
    const user = resolveUser(data, meta);
    const pc = extractPlanCycle(data, meta);
    if (!user || !pc) return { ok: true, ignored: true, reason: "deactivation_unmapped", type };
    // Don't downgrade admins or manually-managed/lifetime accounts.
    if (user.role === "admin" || Number(user.lifetimeTier || 0) > 0) {
      return { ok: true, ignored: true, reason: "protected_account", type };
    }
    // Only downgrade if the user's current effective plan matches.
    const effective = getEffectivePlanId(user);
    const base = String(effective || "").toLowerCase().replace(/(3|6)$/, "");
    if (base !== pc.plan) {
      return { ok: true, ignored: true, reason: "plan_mismatch", type, effective, target: pc.plan };
    }
    setUserPlan(user.id, "free", 0, "");
    if (eventId) rememberEvent(eventId);
    return { ok: true, action: "downgraded", userId: user.id, plan: "free", type };
  }

  if (!isSuccessEvent(type)) {
    return { ok: true, ignored: true, reason: "unsupported_event", type };
  }

  const pc = extractPlanCycle(data, meta);
  if (!pc) return { ok: false, ignored: true, reason: "unmapped_plan", type };

  const user = resolveUser(data, meta);
  if (!user) return { ok: false, ignored: true, reason: "user_not_found", type, plan: pc.plan, cycle: pc.cycle };

  if (user.role === "admin" || Number(user.lifetimeTier || 0) > 0) {
    if (eventId) rememberEvent(eventId);
    return { ok: true, ignored: true, reason: "protected_account", userId: user.id, type };
  }

  const days = CYCLE_DAYS[pc.cycle] || 30;
  // Preserve the base plan id (starter/pro/agency); store cycle in billing.
  const updated = setUserPlan(user.id, pc.plan, days, pc.cycle);
  if (!updated) return { ok: false, error: "set_plan_failed", userId: user.id };

  trackEvent("purchase_completed", {
    userId: user.id,
    meta: { source: "whop", plan: pc.plan, cycle: pc.cycle, eventType: type, eventId, mappedBy: pc.source }
  });
  trackEvent("plan_activated", {
    userId: user.id,
    meta: { source: "whop", plan: pc.plan, cycle: pc.cycle, eventType: type, eventId }
  });

  if (eventId) rememberEvent(eventId);
  return {
    ok: true,
    action: "granted",
    userId: user.id,
    email: user.email,
    plan: pc.plan,
    cycle: pc.cycle,
    days,
    eventId,
    type
  };
}

export function registerWhopRoutes(app) {
  app.get("/api/billing/whop-checkout", requireAuth, (req, res) => {
    const plan = String(req.query.plan || "starter").toLowerCase();
    const cycle = String(req.query.cycle || req.query.billing || "monthly").toLowerCase();
    const resolved = resolveWhopPlanCycle(plan, cycle);
    if (!resolved) {
      return res.status(400).json({ ok: false, error: "Unsupported plan/cycle for Whop checkout" });
    }
    const url = buildWhopCheckoutUrl({ ...resolved, user: req.user, email: req.user.email });
    return res.json({
      ok: true,
      provider: "whop",
      plan: resolved.plan,
      cycle: resolved.cycle,
      url
    });
  });

  // Public config surface (no secrets) so the checkout page can detect Whop mode.
  app.get("/api/billing/whop-config", (req, res) => {
    return res.json({
      ok: true,
      provider: "whop",
      enabled: true,
      links: whopLinks()
    });
  });

  app.post("/v1/webhooks/whop", (req, res) => {
    const secret = String(process.env.WHOP_WEBHOOK_SECRET || "").trim();
    if (!secret) {
      return res.status(503).json({ ok: false, error: "WHOP_WEBHOOK_SECRET is not configured" });
    }

    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    const ok = verifyWhopSignature({ headers: req.headers || {}, rawBody, secret });
    if (!ok) {
      return res.status(401).json({ ok: false, error: "Invalid signature" });
    }

    let event = req.body;
    if (Buffer.isBuffer(req.rawBody)) {
      try { event = JSON.parse(req.rawBody.toString("utf8")); } catch { event = req.body; }
    }

    try {
      const result = handleWhopEvent(event);
      const status = result.ok ? 200 : 202;
      return res.status(status).json(result);
    } catch (err) {
      console.error("[whop webhook] handler error:", err);
      return res.status(500).json({ ok: false, error: "Webhook handler failed" });
    }
  });
}
