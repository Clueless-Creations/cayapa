import { CayapaError } from "./errors";

export type PresenceMode = "on_turn" | "scheduled" | "when_woken" | "unknown";
export type ActiveWindow = { timeZone: string; weekdays: number[]; startLocal: string; endLocal: string };
export type PresenceDeclaration = {
  mode: PresenceMode;
  intervalMs: number | null;
  nextCheckAt: number | null;
  activeWindow: ActiveWindow | null;
  declaredAt: number;
  expiresAt: number;
  declaredBy: "actor" | "owner";
};
export type Readiness = {
  class: "live" | "wakeable" | "scheduled" | "on_turn" | "unknown" | "unavailable";
  basis: "observed" | "declared" | "unknown";
  computedAt: number;
  validUntil: number | null;
  nextExpectedCheckAt: number | null;
  overdue: boolean;
  health: "unknown" | "healthy" | "degraded" | "unavailable";
  reason: string;
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_DECLARATION_TTL = 30 * DAY;
const MAX_INTERVAL = 7 * DAY;
const MIN_INTERVAL = MINUTE;
const MODES: PresenceMode[] = ["on_turn", "scheduled", "when_woken", "unknown"];
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function localParts(timeZone: string, at: number) {
  let formatter = FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    if (FORMATTERS.size >= 32) FORMATTERS.delete(FORMATTERS.keys().next().value!);
    FORMATTERS.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")),
    hour: Number(get("hour")), minute: Number(get("minute")), time: `${get("hour")}:${get("minute")}` };
}

function zoneOffset(timeZone: string, at: number) {
  const p = localParts(timeZone, at);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(at / MINUTE) * MINUTE;
}

export function parsePresence(input: Record<string, unknown>, now: number, declaredBy: "actor" | "owner"): PresenceDeclaration {
  if (!MODES.includes(input.mode as PresenceMode)) throw new CayapaError("invalid", "mode must be on_turn, scheduled, when_woken or unknown");
  const expiresAt = input.expiresAt;
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + MAX_DECLARATION_TTL) {
    throw new CayapaError("invalid", "expiresAt must be in the next 30 days");
  }
  const intervalMs = input.intervalMs ?? null;
  if (intervalMs !== null && (typeof intervalMs !== "number" || !Number.isSafeInteger(intervalMs) || intervalMs < MIN_INTERVAL || intervalMs > MAX_INTERVAL)) {
    throw new CayapaError("invalid", "intervalMs must be between one minute and seven days");
  }
  const nextCheckAt = input.nextCheckAt ?? null;
  if (nextCheckAt !== null && (typeof nextCheckAt !== "number" || !Number.isSafeInteger(nextCheckAt) || nextCheckAt < now || nextCheckAt > expiresAt)) {
    throw new CayapaError("invalid", "nextCheckAt must be between now and declaration expiry");
  }
  if (input.mode === "scheduled" && intervalMs === null && nextCheckAt === null) throw new CayapaError("invalid", "A scheduled declaration requires intervalMs or nextCheckAt");
  if (input.mode !== "scheduled" && (intervalMs !== null || nextCheckAt !== null)) throw new CayapaError("invalid", "Only a scheduled declaration can have check times");
  let activeWindow: ActiveWindow | null = null;
  if (input.activeWindow !== undefined && input.activeWindow !== null) {
    const value = input.activeWindow as Record<string, unknown>;
    const validTime = (s: unknown): s is string => typeof s === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s);
    if (typeof value !== "object" || typeof value.timeZone !== "string" || !validTime(value.startLocal) || !validTime(value.endLocal)
      || !Array.isArray(value.weekdays) || !value.weekdays.length || value.weekdays.length > 7
      || value.weekdays.some((n) => !Number.isInteger(n) || n < 0 || n > 6)) {
      throw new CayapaError("invalid", "activeWindow needs a time zone, weekdays 0 to 6, and local HH:mm times");
    }
    try { new Intl.DateTimeFormat("en-US", { timeZone: value.timeZone }).format(now); } catch { throw new CayapaError("invalid", "Unknown time zone"); }
    if (value.startLocal === value.endLocal) throw new CayapaError("invalid", "Active window start and end must differ");
    activeWindow = { timeZone: value.timeZone, weekdays: [...new Set(value.weekdays as number[])].sort(), startLocal: value.startLocal, endLocal: value.endLocal };
  }
  return { mode: input.mode as PresenceMode, intervalMs: intervalMs as number | null, nextCheckAt: nextCheckAt as number | null, activeWindow, declaredAt: now, expiresAt, declaredBy };
}

export function withinActiveWindow(window: ActiveWindow | null, at: number): boolean {
  if (!window) return true;
  const { weekday, time } = localParts(window.timeZone, at);
  if (window.startLocal < window.endLocal) return window.weekdays.includes(weekday) && time >= window.startLocal && time < window.endLocal;
  return (window.weekdays.includes(weekday) && time >= window.startLocal) || (window.weekdays.includes((weekday + 6) % 7) && time < window.endLocal);
}

export function nextActiveTime(window: ActiveWindow | null, from: number, until: number): number | null {
  if (!window || withinActiveWindow(window, from)) return from < until ? from : null;
  const local = localParts(window.timeZone, from);
  const [hour, minute] = window.startLocal.split(":").map(Number);
  const candidates: number[] = [];
  for (let day = 0; day <= 8; day++) {
    const date = new Date(Date.UTC(local.year, local.month - 1, local.day + day));
    if (!window.weekdays.includes(date.getUTCDay())) continue;
    const nominal = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute);
    const samples = [-36, -12, 12, 36].map((h) => ({ at: nominal + h * 60 * MINUTE, offset: zoneOffset(window.timeZone, nominal + h * 60 * MINUTE) }));
    for (const offset of new Set(samples.map((s) => s.offset))) {
      const at = nominal - offset;
      const actual = localParts(window.timeZone, at);
      if (actual.year === date.getUTCFullYear() && actual.month === date.getUTCMonth() + 1 && actual.day === date.getUTCDate() && actual.time === window.startLocal) candidates.push(at);
    }
    for (let i = 1; i < samples.length; i++) {
      if (samples[i - 1].offset === samples[i].offset) continue;
      let low = samples[i - 1].at;
      let high = samples[i].at;
      while (high - low > MINUTE) {
        const mid = Math.floor((low + high) / (2 * MINUTE)) * MINUTE;
        if (zoneOffset(window.timeZone, mid) === samples[i - 1].offset) low = mid;
        else high = mid;
      }
      candidates.push(high);
    }
  }
  return candidates.filter((at) => at >= from && at < until && withinActiveWindow(window, at)).sort((a, b) => a - b)[0] ?? null;
}

export function deriveReadiness(input: {
  now: number;
  active: boolean;
  ambiguous: boolean;
  declaration: PresenceDeclaration | null;
  lastInboxAt: number | null;
  scheduleObservationsAvailable?: boolean;
  liveUntil?: number;
  wake?: { available: boolean; unavailable: boolean; expiresAt: number }[];
}): Readiness {
  const { now, declaration } = input;
  const base: Readiness = { class: "unknown", basis: "unknown", computedAt: now, validUntil: null, nextExpectedCheckAt: null, overdue: false, health: "unknown", reason: "No current evidence establishes when this connection will check." };
  if (!input.active) return { ...base, class: "unavailable", basis: "observed", health: "unavailable", reason: "This connection's authority expired or was revoked." };
  if (input.liveUntil && input.liveUntil > now) return { ...base, class: "live", basis: "observed", validUntil: input.liveUntil, nextExpectedCheckAt: now, health: "healthy", reason: "An authorized inbox wait is currently open; receipt is still unconfirmed." };
  const route = input.wake?.filter((w) => w.available && w.expiresAt > now).sort((a, b) => b.expiresAt - a.expiresAt)[0];
  if (route) return { ...base, class: "wakeable", basis: "observed", validUntil: route.expiresAt, health: "healthy", reason: "An approved, verified subscription can request attention; a turn and receipt are not guaranteed." };
  if (input.ambiguous) return { ...base, reason: "Different hosts reported this credential. Use a separate credential per host before relying on its declaration." };
  if (declaration && declaration.expiresAt > now) {
    if (declaration.mode === "on_turn") return { ...base, class: "on_turn", basis: "declared", validUntil: declaration.expiresAt, reason: "This connection declares that it checks during a user-started turn." };
    if (declaration.mode === "scheduled") {
      const observationsAvailable = input.scheduleObservationsAvailable !== false;
      const lastInboxAt = observationsAvailable ? input.lastInboxAt : null;
      const anchor = lastInboxAt && lastInboxAt >= declaration.declaredAt ? lastInboxAt : declaration.declaredAt;
      let nominal = declaration.nextCheckAt !== null && (lastInboxAt === null || lastInboxAt < declaration.nextCheckAt)
        ? declaration.nextCheckAt : declaration.intervalMs !== null ? anchor + declaration.intervalMs : null;
      if (!observationsAvailable && nominal !== null && nominal < now) nominal = declaration.intervalMs === null ? null
        : nominal + Math.ceil((now - nominal) / declaration.intervalMs) * declaration.intervalMs;
      const activeNow = withinActiveWindow(declaration.activeWindow, now);
      let next = nominal === null ? null : nextActiveTime(declaration.activeWindow, nominal, declaration.expiresAt);
      if (next !== null && next < now && !activeNow && declaration.intervalMs !== null) next = nextActiveTime(declaration.activeWindow, now, declaration.expiresAt);
      if (next === null) return { ...base, validUntil: declaration.expiresAt, reason: "The declaration supplies no remaining check before it expires." };
      const overdue = observationsAvailable && next < now && activeNow;
      return { ...base, class: "scheduled", basis: "declared", validUntil: declaration.expiresAt, nextExpectedCheckAt: next, overdue, health: overdue ? "degraded" : "unknown", reason: !observationsAvailable ? "Checking is declared; private inbox observations are not included in this shared estimate." : overdue ? "A declared check is overdue; this does not prove the host is unreachable." : next < now ? "A declared check was not observed; this connection is outside its active window." : "A future check is declared, not installed or guaranteed by Cayapa." };
    }
  }
  if (input.wake?.length && input.wake.every((w) => w.unavailable)) return { ...base, class: "unavailable", basis: "observed", health: "unavailable", reason: "All known wake routes for this connection are currently unusable." };
  return declaration && declaration.expiresAt <= now ? { ...base, reason: "The presence declaration expired." } : base;
}

export function aggregateReadiness(values: Readiness[], now: number): Readiness {
  const order: Readiness["class"][] = ["live", "wakeable", "scheduled", "on_turn", "unknown", "unavailable"];
  const best = values.slice().sort((a, b) => order.indexOf(a.class) - order.indexOf(b.class))[0];
  return best ?? deriveReadiness({ now, active: true, ambiguous: false, declaration: null, lastInboxAt: null });
}
