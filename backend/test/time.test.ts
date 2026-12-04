import assert from "node:assert/strict";
import { test } from "node:test";
import { endOfQuietHours, isQuietHours, isValidRecurrence, localParts, nextOccurrence, startOfLocalDay, zonedToUtc } from "../src/brain/time.ts";

test("local parts follow the time zone", () => {
  const d = new Date("2026-03-10T23:30:00Z");
  assert.equal(localParts(d, "UTC").hour, 23);
  assert.equal(localParts(d, "Asia/Tokyo").hour, 8);
  assert.equal(localParts(d, "Asia/Tokyo").dateKey, "2026-03-11");
});

test("zonedToUtc converts wall-clock time, including daylight saving", () => {
  assert.equal(zonedToUtc(2026, 1, 15, 9, 0, "America/New_York").toISOString(), "2026-01-15T14:00:00.000Z");
  assert.equal(zonedToUtc(2026, 7, 15, 9, 0, "America/New_York").toISOString(), "2026-07-15T13:00:00.000Z");
  assert.equal(zonedToUtc(2026, 3, 10, 9, 0, "UTC").toISOString(), "2026-03-10T09:00:00.000Z");
});

test("quiet hours wrap around midnight", () => {
  assert.equal(isQuietHours(new Date("2026-03-10T23:30:00Z"), "UTC", 23, 7), true);
  assert.equal(isQuietHours(new Date("2026-03-10T03:00:00Z"), "UTC", 23, 7), true);
  assert.equal(isQuietHours(new Date("2026-03-10T07:00:00Z"), "UTC", 23, 7), false);
  assert.equal(isQuietHours(new Date("2026-03-10T15:00:00Z"), "UTC", 23, 7), false);
  assert.equal(isQuietHours(new Date("2026-03-10T03:00:00Z"), "UTC", 5, 5), false);
});

test("end of quiet hours is the next morning when started late, the same morning when early", () => {
  assert.equal(endOfQuietHours(new Date("2026-03-10T23:30:00Z"), "UTC", 23, 7).toISOString(), "2026-03-11T07:00:00.000Z");
  assert.equal(endOfQuietHours(new Date("2026-03-10T03:00:00Z"), "UTC", 23, 7).toISOString(), "2026-03-10T07:00:00.000Z");
  const noon = new Date("2026-03-10T12:00:00Z");
  assert.equal(endOfQuietHours(noon, "UTC", 23, 7).getTime(), noon.getTime());
});

test("recurrence rules", () => {
  assert.equal(isValidRecurrence("daily@09:00"), true);
  assert.equal(isValidRecurrence("weekly@mon@18:30"), true);
  assert.equal(isValidRecurrence("daily@25:00"), false);
  assert.equal(isValidRecurrence("every day"), false);
  const after = new Date("2026-03-10T10:00:00Z"); // a Tuesday
  assert.equal(nextOccurrence("daily@09:00", after, "UTC").toISOString(), "2026-03-11T09:00:00.000Z");
  assert.equal(nextOccurrence("daily@11:00", after, "UTC").toISOString(), "2026-03-10T11:00:00.000Z");
  assert.equal(nextOccurrence("weekly@mon@08:00", after, "UTC").toISOString(), "2026-03-16T08:00:00.000Z");
  assert.equal(nextOccurrence("weekly@tue@08:00", after, "UTC").toISOString(), "2026-03-17T08:00:00.000Z");
});

test("start of the local day", () => {
  assert.equal(startOfLocalDay(new Date("2026-03-10T23:30:00Z"), "Asia/Tokyo").toISOString(), "2026-03-10T15:00:00.000Z");
});
