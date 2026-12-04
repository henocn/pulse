import type { PulseState } from "../db/store.ts";
import { localParts, minutes } from "./time.ts";

export type Rng = () => number;

export function defaultState(now: Date): PulseState {
  return {
    mood: 0.6,
    energy: 0.7,
    availability: "free",
    updatedAt: now.toISOString(),
    lastUserMessageAt: null,
    lastSpontaneousAt: null,
    lastInitiativeCheckAt: null,
    lastConsolidationDay: null,
  };
}

const clamp = (v: number): number => Math.min(1, Math.max(0, v));

/** Energy follows a daily curve: low at night, peaks late morning and late afternoon. */
export function energyTarget(hour: number): number {
  if (hour < 6) return 0.2;
  if (hour < 9) return 0.55;
  if (hour < 12) return 0.9;
  if (hour < 14) return 0.65;
  if (hour < 18) return 0.85;
  if (hour < 22) return 0.6;
  return 0.35;
}

/**
 * Slowly moves the internal state with time. Mood drifts toward a calm baseline,
 * energy toward the daily curve, and availability is re-rolled at most every 20 minutes
 * (busier during working hours). A busy state makes delayed replies more likely.
 */
export function evolve(state: PulseState, now: Date, timeZone: string, rng: Rng): PulseState {
  const elapsed = now.getTime() - new Date(state.updatedAt).getTime();
  if (elapsed < minutes(5)) return state;
  const hours = Math.min(elapsed / 3_600_000, 6);
  const hour = localParts(now, timeZone).hour;
  const energy = clamp(state.energy + (energyTarget(hour) - state.energy) * Math.min(1, 0.35 * hours + 0.1));
  const mood = clamp(state.mood + (0.6 - state.mood) * Math.min(1, 0.1 * hours) + (rng() - 0.5) * 0.04);
  let availability = state.availability;
  if (elapsed >= minutes(20)) {
    const working = hour >= 9 && hour < 18;
    const busyChance = (working ? 0.3 : 0.1) * (energy < 0.4 ? 0.5 : 1);
    availability = rng() < busyChance ? "busy" : "free";
  }
  return { ...state, mood, energy, availability, updatedAt: now.toISOString() };
}

export function onUserMessage(state: PulseState, now: Date): PulseState {
  return { ...state, mood: clamp(state.mood + 0.02), lastUserMessageAt: now.toISOString() };
}

export function describeState(state: PulseState): string {
  const level = (v: number): string => (v > 0.7 ? "high" : v > 0.4 ? "medium" : "low");
  return `mood ${level(state.mood)}, energy ${level(state.energy)}, ${state.availability === "busy" ? "busy" : "available"}`;
}
