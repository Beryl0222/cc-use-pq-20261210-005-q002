import { order } from "../rights/check.js";
import type { Decision } from "../screening/allocate.js";
import { intakeChanges } from "./intake.js";
import { fingerprint, readSeal } from "./archive.js";

function location(value: Decision | undefined) {
  const chosen = value?.attempts.find(row => row.choice === value.selected);
  return chosen ? { room: chosen.room, begin: chosen.begin, end: chosen.end } : null;
}

function disambig(before: Decision, after: Decision) {
  if (before.outcome !== after.outcome) return "outcome";
  if (before.film !== after.film || before.edition !== after.edition || before.track !== after.track) {
    return "material";
  }
  if (fingerprint(location(before)) !== fingerprint(location(after))) return "slot";
  return "evidence";
}

function handoverChanges(before: string, after: string) {
  return before === after ? [] : [{ before, after }];
}

export async function compare(beforePath: string, afterPath: string) {
  const [before, after] = await Promise.all([readSeal(beforePath), readSeal(afterPath)]);
  if (before.report.festival !== after.report.festival) throw new Error("reports belong to different festivals");
  if (before.report.cutoff > after.report.cutoff) throw new Error("reports are not in receipt order");
  const earlier = new Map(before.report.screenings.map(item => [item.id, item]));
  const later = new Map(after.report.screenings.map(item => [item.id, item]));
  const ids = new Set([...earlier.keys(), ...later.keys()]);
  const screenings = [];
  for (const id of [...ids].sort(order)) {
    const a = earlier.get(id);
    const b = later.get(id);
    if (a && b && fingerprint(a) === fingerprint(b)) continue;
    screenings.push({
      id,
      change: !a ? "added" : !b ? "removed" : disambig(a, b),
      before: a ? { outcome: a.outcome, slot: location(a), choices: a.attempts.map(row => row.code) } : null,
      after: b ? { outcome: b.outcome, slot: location(b), choices: b.attempts.map(row => row.code) } : null,
    });
  }
  const oldUsed = new Map(before.report.usage.map(row => [row.reference, row.count]));
  const newUsed = new Map(after.report.usage.map(row => [row.reference, row.count]));
  const grantIds = new Set([...oldUsed.keys(), ...newUsed.keys()]);
  const licenceUsage = [];
  for (const reference of [...grantIds].sort(order)) {
    const oldCount = oldUsed.get(reference) ?? 0;
    const newCount = newUsed.get(reference) ?? 0;
    if (oldCount !== newCount) licenceUsage.push({ reference, before: oldCount, after: newCount });
  }

  // Responsibility changes are compared on their usable state, so a
  // confirmation that has not yet been paired shows up as a handover change
  // long before it may authorise anything.
  const key = (row: { film: string; edition: string | null; district: string; from: string; to: string }) =>
    [row.film, row.edition ?? "*", row.district, row.from, row.to].join("/");
  const oldHandovers = new Map(before.report.successions.map(row => [key(row), {
    status: row.status, effective: row.effective }]));
  const newHandovers = new Map(after.report.successions.map(row => [key(row), {
    status: row.status, effective: row.effective }]));
  const successionKeys = new Set([...oldHandovers.keys(), ...newHandovers.keys()]);
  const successions = [];
  for (const id of [...successionKeys].sort(order)) {
    const a = oldHandovers.get(id) ?? null;
    const b = newHandovers.get(id) ?? null;
    const changes = handoverChanges(fingerprint(a), fingerprint(b));
    if (changes.length) successions.push({ handover: id, before: a, after: b });
  }

  return {
    from: { checksum: before.checksum, cutoff: before.report.cutoff },
    to: { checksum: after.checksum, cutoff: after.report.cutoff },
    policyChanged: before.report.inputs.policy !== after.report.inputs.policy,
    programmeChanged: before.report.inputs.programme !== after.report.inputs.programme,
    screenings,
    successions,
    licenceUsage,
    intake: intakeChanges(before.report, after.report),
  };
}
