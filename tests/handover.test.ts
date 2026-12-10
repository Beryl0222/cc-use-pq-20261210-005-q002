import assert from "node:assert/strict";
import { test } from "node:test";
import { readChunks } from "../src/exchange/delivery.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { replay } from "../src/rights/register.js";
import { successionFor } from "../src/rights/succession.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import { choice, delivery, grant, hold, request } from "./fixtures.js";

const policy = {
  festival: "Lantern",
  partners: ["NorthStudio", "CityUnit", "GuestArchive"],
  rooms: [
    { id: "Gallery", district: "River", capacity: 60, tracks: ["main", "caption"] },
    { id: "EastHall", district: "East", capacity: 80, tracks: ["caption", "main"] },
  ],
  films: [
    { id: "Reeds", title: "Reeds and canals", holders: ["NorthStudio", "CityUnit"],
      editions: [{ id: "Full", runtime: 30, tracks: ["main", "caption"] }] },
  ],
};
const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);
const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);
const city = (id: string, received: number, rows: string[][]) => delivery("CityUnit", id, received, rows);
const incoming = (id: string, received: number, rows: string[][]) => delivery("IncomingUnit", id, received, rows);

const notice = (key: string, effective = 180, version = 1, extra: Partial<{
  from: string; to: string; district: string; edition: string;
}> = {}) => ["HANDOVER", key, String(version), "Reeds", extra.edition ?? "Full", extra.district ?? "River",
  extra.from ?? "NorthStudio", extra.to ?? "IncomingUnit", String(effective), "Transfer confirmation"];

const programme = (choices = [choice("Across", 170), choice("After", 190), choice("Before", 140)]) =>
  readProgramme({ requests: [request("First", { choices, received: 74, latest: 260 })], bookings: [] }, catalogue);

const early = north("NorthOriginal", 40, [grant("RiverOne", 1, { count: 3, begin: 100, end: 220 })]);
const cityGrant = city("CityOriginal", 45, [grant("CityFull", 1, { begin: 100, end: 220 })]);
const incomingGrant = incoming("IncomingOriginal", 50, [grant("IncomingOne", 1, {
  count: 3, begin: 100, end: 220, note: "Incoming custodian grant",
})]);

test("a handover without the second confirmation never authorises the incoming custodian", () => {
  const half = source("Intake", early, cityGrant, incomingGrant,
    north("NorthConfirm", 60, [notice("Move")]));
  const waiting = replay(catalogue, [half], 70);
  assert.deepEqual(waiting.successions.map(row => [row.status, row.effective]), [["unpaired", null]]);
  assert.equal(successionFor(waiting.successions, "Reeds", "Full", "River"), null);
  // Before the change the incoming partner may not grant, so nothing is applied.
  assert.deepEqual(waiting.grants.map(row => row.origin.partner).sort(), ["CityUnit", "NorthStudio"]);
  const refused = waiting.decisions.filter(row => row.outcome === "refused");
  assert.ok(refused.some(row => row.origin.delivery === "IncomingOriginal"));
  const screening = allocate(catalogue, programme([choice("After", 190)]), waiting, 80);
  // A pending confirmation is not treated as an accomplished handover: the
  // recorded custodian remains responsible and its licence still governs.
  assert.equal(screening.decisions[0].outcome, "allocated");
  assert.equal(screening.decisions[0].attempts[0].code, "available");
  assert.deepEqual(screening.decisions[0].attempts[0].periods?.[0].holders.map(row => row.holder).sort(),
    ["CityUnit", "NorthStudio"]);
  assert.deepEqual(screening.decisions[0].attempts[0].handoverProblems?.map(row => row.status), ["unpaired"]);
});

test("an incoming custodian introduced only by the sealed pair can grant from the change", () => {
  const row = notice("Move");
  const paired = source("Intake", early, cityGrant,
    north("NorthConfirm", 60, [row]),
    delivery("IncomingUnit", "SouthConfirm", 80, [row]),
    delivery("IncomingUnit", "IncomingOriginal", 82, [grant("IncomingOne", 1, {
      count: 2, begin: 100, end: 220, note: "Incoming custodian grant",
    })]));
  const registry = replay(catalogue, [paired], 90);
  assert.equal(registry.successions[0].status, "confirmed");
  assert.deepEqual(registry.sources.map(row => [row.partner, row.status]).sort(),
    [["CityUnit", "received"], ["IncomingUnit", "received"], ["IncomingUnit", "received"],
      ["NorthStudio", "received"], ["NorthStudio", "received"]]);
  const answers = allocate(catalogue, programme([choice("After", 190)]), registry, 100);
  assert.equal(answers.decisions[0].outcome, "allocated");
  assert.deepEqual(answers.decisions[0].attempts[0].holders?.map(row => row.holder).sort(),
    ["CityUnit", "IncomingUnit"]);
});

test("the paired confirmation switches responsibility at the agreed minute, not the receipt minute", () => {
  const both = source("Intake", early, cityGrant, incomingGrant,
    north("NorthConfirm", 60, [notice("Move")]),
    incoming("SouthConfirm", 80, [notice("Move")]));
  const before = replay(catalogue, [both], 79);
  assert.equal(before.successions[0].status, "unpaired");
  assert.deepEqual(before.successions[0].confirmations.map(row => row.partner), ["NorthStudio"]);
  assert.equal(successionFor(before.successions, "Reeds", "Full", "River"), null);
  const paired = replay(catalogue, [both], 80);
  assert.equal(paired.successions[0].status, "confirmed");
  assert.equal(paired.successions[0].effective, 180);
  assert.equal(paired.successions[0].confirmedAt, 80);
  assert.deepEqual(paired.successions[0].confirmations.map(row => row.partner), ["IncomingUnit", "NorthStudio"]);
  assert.equal(successionFor(paired.successions, "Reeds", "Full", "River")?.to, "IncomingUnit");

  const answers = allocate(catalogue, programme(), paired, 100);
  assert.equal(answers.decisions[0].selected, "Across");
  const across = answers.decisions[0].attempts[0];
  const after = allocate(catalogue, programme([choice("After", 190)]), paired, 100).decisions[0].attempts[0];
  const earlier = allocate(catalogue, programme([choice("Before", 140)]), paired, 100).decisions[0].attempts[0];
  // 170-200 crosses the change: NorthStudio for 170-180, IncomingUnit for 180-200,
  // and CityUnit (a separate co-holder) has to consent to the whole slot.
  assert.equal(across.end, 200);
  assert.deepEqual(across.periods?.map(row => [row.begin, row.end, row.custodian, row.retired]), [
    [170, 180, "NorthStudio", null], [180, 200, "IncomingUnit", "NorthStudio"],
  ]);
  assert.deepEqual(across.handover?.confirmations.map(row => row.partner), ["IncomingUnit", "NorthStudio"]);
  assert.equal(across.handover?.effective, 180);
  assert.deepEqual(across.periods?.map(row => row.holders.map(item => item.holder).sort()), [
    ["CityUnit", "NorthStudio"], ["CityUnit", "IncomingUnit"],
  ]);
  assert.equal(across.code, "available");
  assert.equal(after.code, "available");
  assert.deepEqual(after.periods?.map(row => row.holders.map(item => item.holder).sort()),
    [["CityUnit", "IncomingUnit"]]);
  assert.deepEqual(earlier.periods?.map(row => row.holders.map(item => item.holder).sort()),
    [["CityUnit", "NorthStudio"]]);
  assert.deepEqual(answers.usage.map(row => row.reference), [
    "CityUnit/grant/CityFull", "IncomingUnit/grant/IncomingOne", "NorthStudio/grant/RiverOne",
  ]);
});

test("a co-holder outside the handover keeps its veto on both sides of the change", () => {
  const both = source("Intake", early, cityGrant, incomingGrant,
    north("NorthConfirm", 60, [notice("Move")]),
    incoming("SouthConfirm", 80, [notice("Move")]));
  const registry = replay(catalogue, [both], 80);
  const onlyIncoming = readProgramme({ requests: [request("After", { choices: [choice("After", 190)],
    received: 74, latest: 260 })], bookings: [] }, catalogue);
  const blockers = city("CityPaused", 82, [hold("CityPause", 1, { begin: 185, end: 215 })]);
  const withHold = replay(catalogue, [both, source("CityPause", blockers)], 90);
  assert.equal(withHold.successions[0].status, "confirmed");
  assert.equal(allocate(catalogue, onlyIncoming, registry, 90).decisions[0].outcome, "allocated");
  const paused = allocate(catalogue, onlyIncoming, withHold, 90);
  assert.equal(paused.decisions[0].outcome, "refused");
  assert.equal(paused.decisions[0].attempts[0].code, "held");
  assert.equal(paused.decisions[0].attempts[0].holds?.[0].origin.partner, "CityUnit");
});

test("disagreeing minutes, withdrawal and a lone confirmation each refuse the change", () => {
  const disagree = source("Intake", early, cityGrant,
    north("NorthConfirm", 60, [notice("Move", 180)]),
    incoming("SouthConfirm", 80, [notice("Move", 181)]));
  const minutes = replay(catalogue, [disagree], 90);
  assert.equal(minutes.successions[0].status, "effective_minute_disagrees");
  assert.equal(minutes.successions[0].effective, null);

  const withdrawn = source("Intake", early, cityGrant,
    north("NorthConfirm", 60, [notice("Move")]),
    incoming("SouthConfirm", 80, [notice("Move")]),
    incoming("SouthCancel", 85, [["CANCEL", "Move", "2", "handover", "Confirmation withdrawn"]]));
  const pulled = replay(catalogue, [withdrawn], 90);
  assert.equal(pulled.successions[0].status, "withdrawn");
  assert.equal(pulled.successions[0].effective, null);
  // The withdrawal is visible, but the old custodian remains responsible and
  // the programme is still processed against its unchanged licence.
  const screening = allocate(catalogue, programme([choice("After", 190)]), pulled, 90);
  assert.equal(screening.decisions[0].outcome, "allocated");
  assert.deepEqual(screening.decisions[0].attempts[0].periods?.[0].holders.map(row => row.holder),
    ["CityUnit", "NorthStudio"]);
  assert.deepEqual(screening.decisions[0].attempts[0].handoverProblems?.map(row => row.status), ["withdrawn"]);

  const stray = source("Intake", early, cityGrant,
    north("NorthConfirm", 60, [notice("Move")]),
    delivery("GuestArchive", "GuestConfirm", 80, [notice("Move")]));
  const wrong = replay(catalogue, [stray], 90);
  assert.equal(wrong.successions[0].status, "misattributed");
  assert.match(wrong.successions[0].detail, /GuestArchive/);
});

test("the transfer applies only to its own district and edition", () => {
  const east = north("EastOriginal", 41, [grant("EastGrant", 1, { district: "East", begin: 100, end: 220 })]);
  const eastIncoming = incoming("EastIncoming", 51, [grant("EastIncomingGrant", 1, {
    district: "East", begin: 100, end: 220, note: "East custodian grant",
  })]);
  const rows = source("Intake", early, cityGrant, east, eastIncoming,
    north("NorthConfirm", 60, [notice("Move")]),
    incoming("SouthConfirm", 80, [notice("Move")]));
  const registry = replay(catalogue, [rows], 90);
  assert.equal(registry.successions.length, 1);
  assert.equal(successionFor(registry.successions, "Reeds", "Full", "East"), null);
  const other = readProgramme({ requests: [request("East", { choices: [choice("EastSlot", 190, "EastHall")],
    received: 74, latest: 260 })], bookings: [] }, catalogue);
  const screening = allocate(catalogue, other, registry, 90);
  assert.equal(screening.decisions[0].outcome, "refused");
  // East is untouched: the incoming partner still cannot act there and
  // NorthStudio keeps its unchanged position.
  assert.equal(screening.decisions[0].attempts[0].code, "rights_missing");
  const shifted = notice("Move", 180);
  shifted[4] = "Other";
  const bad = replay(catalogue, [source("Intake", north("Bad", 50, [shifted]))], 60);
  assert.equal(bad.successions.length, 0);
  assert.equal(bad.decisions[0].outcome, "refused");
  assert.equal(bad.decisions[0].detail, "handover names an unregistered edition");
});

test("an unconfirmed handover cannot be adopted through one side's lone material", () => {
  const lone = source("Intake", early, cityGrant, incomingGrant,
    incoming("SouthConfirm", 80, [notice("Move")]));
  const registry = replay(catalogue, [lone], 90);
  assert.equal(registry.successions[0].status, "unpaired");
  assert.equal(successionFor(registry.successions, "Reeds", "Full", "River"), null);
  const screening = allocate(catalogue, programme([choice("After", 190)]), registry, 90);
  assert.equal(screening.decisions[0].outcome, "allocated");
  assert.deepEqual(screening.decisions[0].attempts[0].holders?.map(row => row.holder).sort(),
    ["CityUnit", "NorthStudio"]);
  assert.deepEqual(screening.decisions[0].attempts[0].handoverProblems?.map(row => row.status), ["unpaired"]);
});

test("two live confirmations from one side, and chained transfers, are handled explicitly", () => {
  const first = source("Intake", early, cityGrant,
    north("NorthA", 60, [notice("Move")]),
    north("NorthB", 61, [notice("Other")]),
    incoming("SouthA", 80, [notice("Move")]),
    incoming("SouthB", 81, [notice("Other")]));
  const confused = replay(catalogue, [first], 90);
  assert.ok(confused.successions.every(row => row.status === "ambiguous"));
  assert.equal(confused.successions[0].effective, null);
  const stuck = allocate(catalogue, programme([choice("After", 190)]), confused, 90);
  assert.deepEqual(stuck.decisions[0].attempts[0].periods?.[0].holders.map(row => row.holder).sort(),
    ["CityUnit", "NorthStudio"]);

});

test("a cancelled handover from both sides leaves the original relationship intact", () => {
  const rows = source("Intake", early, cityGrant, incomingGrant,
    north("NorthConfirm", 60, [notice("Move")]),
    incoming("SouthConfirm", 80, [notice("Move")]),
    north("NorthCancel", 84, [["CANCEL", "Move", "2", "handover", "Agreement withdrawn"]]),
    incoming("SouthCancel", 86, [["CANCEL", "Move", "2", "handover", "Agreement withdrawn"]]));
  const registry = replay(catalogue, [rows], 100);
  assert.equal(registry.successions[0].status, "withdrawn");
  assert.deepEqual(registry.successions[0].confirmations.map(row => row.partner),
    ["IncomingUnit", "NorthStudio"]);
  assert.deepEqual(registry.handovers, []);
  const answers = allocate(catalogue, programme([choice("After", 190)]), registry, 100);
  assert.deepEqual(answers.decisions[0].attempts[0].periods?.map(row => row.holders.map(item => item.holder).sort()),
    [["CityUnit", "NorthStudio"]]);
});
