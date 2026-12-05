import type { Brain } from "./conversation.ts";
import { decideInitiative } from "./decision.ts";
import { consolidateRules, renderMemory, renderSchedule } from "./memory.ts";
import { defaultState, describeState, evolve } from "./state.ts";
import { endOfQuietHours, formatLocal, isQuietHours, localParts, minutes, nextOccurrence, startOfLocalDay } from "./time.ts";

const MAX_ATTEMPTS = 3;
const SWEEP_AFTER_MS = 60_000;

export interface TickReport {
  swept: number;
  actionsRun: number;
  initiative: "none" | "skipped" | "silent" | "sent";
  consolidated: boolean;
}

/**
 * One heartbeat. Called every few seconds by the host; every step is idempotent and cheap when idle.
 * 1. evolve the internal state, 2. answer messages that fell through the cracks,
 * 3. run due scheduled actions, 4. maybe take the initiative, 5. nightly housekeeping.
 */
export async function tick(brain: Brain, now: Date): Promise<TickReport> {
  const { store, cfg } = brain.deps;
  const report: TickReport = { swept: 0, actionsRun: 0, initiative: "none", consolidated: false };

  // 1. internal state
  const state0 = store.getState(() => defaultState(now));
  const state1 = evolve(state0, now, cfg.timezone, brain.deps.rng);
  if (state1 !== state0) store.saveState(state1);
  if (brain.isOnline(now)) {
    store.markDelivered(now.toISOString());
    store.touchOnline(now.toISOString());
  }

  // 2. unanswered inbound messages (server restart, crash between receive and reply)
  const cutoff = new Date(now.getTime() - SWEEP_AFTER_MS).toISOString();
  for (const m of store.unhandledUserMessagesBefore(cutoff)) {
    if (brain.isInFlight(m.id)) continue;
    report.swept++;
    await brain.processInbound(m.id);
  }

  // 3. due actions
  for (const action of store.dueActions(now.toISOString())) {
    const { startHour, endHour } = cfg.quietHours;
    if (action.kind === "message" && isQuietHours(now, cfg.timezone, startHour, endHour)) {
      store.updateActionTiming(action.id, endOfQuietHours(now, cfg.timezone, startHour, endHour).toISOString());
      continue;
    }
    let sent = false;
    try {
      sent = await brain.runAction(action);
    } catch (err) {
      const attempts = store.bumpAttempts(action.id);
      store.log("action_failed", JSON.stringify({ id: action.id, attempts }), String(err instanceof Error ? err.message : err).slice(0, 200), now.toISOString());
      if (attempts < MAX_ATTEMPTS) {
        store.updateActionTiming(action.id, new Date(now.getTime() + minutes(2 * attempts)).toISOString());
      } else if (action.recurrence) {
        // Give up on this occurrence only: a recurring item is never lost because of one bad day.
        store.rescheduleAction(action.id, nextOccurrence(action.recurrence, now, cfg.timezone).toISOString(), now.toISOString());
      } else {
        store.finishAction(action.id, "failed", now.toISOString());
      }
      continue;
    }
    report.actionsRun++;
    store.log("action_run", JSON.stringify({ id: action.id, kind: action.kind, sent }), action.reason, now.toISOString());
    if (action.recurrence) {
      store.rescheduleAction(action.id, nextOccurrence(action.recurrence, now, cfg.timezone).toISOString(), now.toISOString());
    } else {
      store.finishAction(action.id, sent ? "done" : "skipped", now.toISOString());
    }
  }

  // 4. initiative
  report.initiative = await maybeInitiative(brain, now);

  // 5. nightly housekeeping (03:00-04:00 local, once per day)
  const parts = localParts(now, cfg.timezone);
  const state2 = store.getState(() => defaultState(now));
  if (parts.hour === 3 && state2.lastConsolidationDay !== parts.dateKey) {
    const result = consolidateRules(store, now);
    store.purgeUnlinkedAttachments(new Date(now.getTime() - 24 * 3600_000).toISOString());
    store.saveState({ ...state2, lastConsolidationDay: parts.dateKey });
    store.log("consolidation", JSON.stringify(result), "nightly housekeeping", now.toISOString());
    report.consolidated = true;
  }
  return report;
}

async function maybeInitiative(brain: Brain, now: Date): Promise<TickReport["initiative"]> {
  const { store, cfg, llm } = brain.deps;
  const state = store.getState(() => defaultState(now));
  const { startHour, endHour } = cfg.quietHours;
  const lim = cfg.limits;

  if (isQuietHours(now, cfg.timezone, startHour, endHour)) return "none";
  if (!state.lastUserMessageAt) return "none"; // never talked yet: do not open the conversation cold
  const since = (iso: string | null): number => (iso ? now.getTime() - new Date(iso).getTime() : Infinity);
  if (since(state.lastUserMessageAt) < minutes(lim.minSilenceBeforeInitiativeMinutes)) return "none";
  if (since(state.lastSpontaneousAt) < minutes(lim.minGapSpontaneousMinutes)) return "none";
  // Unpredictable rhythm: after half the usual interval, each tick has a small chance to think about
  // writing, so checks land at random moments (about every PULSE_INITIATIVE_CHECK_MINUTES on average).
  const sinceCheck = since(state.lastInitiativeCheckAt);
  if (sinceCheck < minutes(lim.initiativeCheckMinutes) / 2) return "none";
  const chance = (cfg.heartbeatSeconds * 1000) / minutes(lim.initiativeCheckMinutes);
  if (sinceCheck < minutes(lim.initiativeCheckMinutes) * 2 && brain.deps.rng() >= chance) return "none";

  const today = startOfLocalDay(now, cfg.timezone).toISOString();
  if (store.countMessagesSince(["spontaneous", "scheduled"], today) >= lim.maxSpontaneousPerDay) return "none";

  // Calm down when the user does not answer: never pile up more than two unanswered messages.
  const recent = store.recentMessages(4);
  let trailing = 0;
  for (let i = recent.length - 1; i >= 0 && recent[i]?.role === "pulse"; i--) trailing++;
  if (trailing >= 2) return "none";

  store.saveState({ ...state, lastInitiativeCheckAt: now.toISOString() });
  try {
    const sentToday = store.countMessagesSince(["spontaneous", "scheduled"], today);
    const hoursSinceFirst = state.lastSpontaneousAt ? Math.round(since(state.lastSpontaneousAt) / 360_000) / 10 : null;
    const context = [
      `Current time: ${formatLocal(now, cfg.timezone)}`,
      `Minutes since the last message from ${cfg.userName}: ${Math.round(since(state.lastUserMessageAt) / 60000)}`,
      `Times you wrote first today: ${sentToday} (a close friend usually does 1 to 3 times a day; hard limit ${lim.maxSpontaneousPerDay})`,
      hoursSinceFirst === null ? "You have never written first yet." : `Hours since you last wrote first: ${hoursSinceFirst}`,
      `Your internal state: ${describeState(state)}`,
      renderMemory(store, cfg.timezone, 6000),
      renderSchedule(store, cfg.timezone),
      "Recent conversation:\n" +
        recent
          .concat(store.recentMessages(10))
          .filter((m, i, all) => all.findIndex((x) => x.id === m.id) === i)
          .sort((a, b) => a.id - b.id)
          .map((m) => `${m.role === "user" ? cfg.userName : "you"}: ${m.text}`)
          .join("\n"),
    ].join("\n\n");
    const decision = await decideInitiative(llm, context);
    store.log("initiative", JSON.stringify({ write: decision.write }), decision.why, now.toISOString());
    if (!decision.write) return "silent";
    const ids = await brain.compose({ kind: "spontaneous", intent: decision.intent, why: decision.why });
    if (ids.length === 0) return "silent";
    const fresh = store.getState(() => defaultState(now));
    store.saveState({ ...fresh, lastSpontaneousAt: now.toISOString() });
    return "sent";
  } catch (err) {
    store.log("initiative_failed", String(err instanceof Error ? err.message : err).slice(0, 200), null, now.toISOString());
    return "skipped";
  }
}
