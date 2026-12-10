import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pack, readChunks } from "../src/exchange/delivery.js";
import { handoverFor } from "../src/exchange/handover.js";
import { compute, issue, readSeal, verify } from "../src/reports/archive.js";
import { compare } from "../src/reports/changes.js";
import { evidence } from "../src/reports/evidence.js";
import { inspectIntake } from "../src/reports/intake.js";
import { choice, grant, hold, request } from "./fixtures.js";

const policy = {
  festival: "Lantern",
  partners: ["NorthStudio", "CityUnit", "IncomingUnit"],
  rooms: [
    { id: "Gallery", district: "River", capacity: 60, tracks: ["main", "caption"] },
    { id: "EastHall", district: "East", capacity: 80, tracks: ["main", "caption"] },
  ],
  films: [
    { id: "Reeds", title: "Reeds and canals", holders: ["NorthStudio", "CityUnit"],
      editions: [{ id: "Full", runtime: 30, tracks: ["main", "caption"] }] },
  ],
};

const north = (id: string, received: number, rows: string[][]) =>
  pack({ partner: "NorthStudio", id, received }, rows);
const city = (id: string, received: number, rows: string[][]) =>
  pack({ partner: "CityUnit", id, received }, rows);
const incoming = (id: string, received: number, rows: string[][]) =>
  pack({ partner: "IncomingUnit", id, received }, rows);
const transfer = (effective = 180) => ["HANDOVER", "Move", "1", "Reeds", "Full", "River",
  "NorthStudio", "IncomingUnit", String(effective), "Confirmed transfer"];

const base = [
  north("NorthOriginal", 40, [grant("RiverOne", 1, { count: 3, begin: 100, end: 220 })]),
  city("CityOriginal", 45, [grant("CityFull", 1, { begin: 100, end: 220 })]),
  incoming("IncomingOriginal", 50, [grant("IncomingOne", 1, {
    count: 3, begin: 100, end: 220, note: "Incoming custodian grant",
  })]),
  north("NorthConfirm", 60, [transfer()]),
];

async function work(later: Buffer[] = []) {
  const directory = await mkdtemp(join(tmpdir(), "screening-transfer-"));
  const local = (name: string) => join(directory, name);
  const json = async (name: string, value: unknown) => writeFile(local(name), JSON.stringify(value) + "\n");
  const bytes = Buffer.concat([...base, ...later]);
  const programme = { requests: [
    request("Across", { received: 74, latest: 260, choices: [choice("Across", 170), choice("After", 190)] }),
  ], bookings: [] };
  await Promise.all([json("policy.json", policy), json("programme.json", programme),
    json("manifest.json", { sources: [{ label: "Intake", file: "receipts.csv", handover: "handover.json" }] }),
    writeFile(local("receipts.csv"), bytes)]);
  await json("handover.json", { schema: "screening-handover/1", ...handoverFor(readChunks("Intake", [bytes]), 96) });
  return {
    directory, local, json, bytes,
    inputs: { policy: local("policy.json"), programme: local("programme.json"),
      manifest: local("manifest.json"), width: 4096 },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

test("a late confirmation changes the programme only in the archive phase that contains it", async t => {
  const desk = await work([incoming("SouthConfirm", 86, [transfer()])]);
  t.after(desk.close);
  const early = desk.local("at-85.json");
  const late = desk.local("at-90.json");
  const before = await issue(desk.inputs, 85, early);
  const after = await issue(desk.inputs, 90, late);

  assert.equal(before.report.successions[0].status, "unpaired");
  assert.equal(before.report.successions[0].effective, null);
  assert.equal(before.report.deliveries.some(row => row.partner === "IncomingUnit" &&
    row.delivery === "SouthConfirm"), false);
  assert.equal(before.report.screenings[0].attempts[0].code, "available");
  assert.equal(before.report.screenings[0].selected, "Across");

  assert.equal(after.report.successions[0].status, "confirmed");
  assert.equal(after.report.successions[0].effective, 180);
  assert.equal(after.report.successions[0].confirmedAt, 86);
  const across = after.report.screenings[0].attempts[0];
  assert.deepEqual(across.periods?.map(row => [row.begin, row.end, row.custodian]), [
    [170, 180, "NorthStudio"], [180, 200, "IncomingUnit"],
  ]);
  assert.deepEqual(across.periods?.map(row => row.holders.map(item => item.holder).sort()), [
    ["CityUnit", "NorthStudio"], ["CityUnit", "IncomingUnit"],
  ]);
  // Only the intervals actually used are charged to their custodians.
  assert.deepEqual(after.report.usage.map(row => row.reference), [
    "CityUnit/grant/CityFull", "IncomingUnit/grant/IncomingOne", "NorthStudio/grant/RiverOne",
  ]);
  assert.deepEqual(after.report.summary.counts, { allocated: 1, refused: 0, received_later: 0 });

  const changes = await compare(early, late);
  assert.deepEqual(changes.successions.map(row => [row.before?.status ?? null, row.after?.status ?? null]),
    [["unpaired", "confirmed"]]);
  assert.deepEqual(changes.screenings.map(row => [row.id, row.change]), [["Across", "evidence"]]);
  assert.ok(changes.intake.some(row => row.receipt === "IncomingUnit/SouthConfirm"));
  assert.equal((await verify(late, desk.inputs)).verified, true);
});

test("intake and evidence explain which side and which minutes a screening used", async t => {
  const desk = await work([incoming("SouthConfirm", 86, [transfer()])]);
  t.after(desk.close);
  const target = desk.local("issued.json");
  const report = await issue(desk.inputs, 90, target);

  const paired = await inspectIntake(target, "IncomingUnit", "SouthConfirm");
  assert.equal(paired.cutoff, 90);
  assert.deepEqual(paired.confirmations.map(row => [row.state, row.effective, row.from, row.to]),
    [["confirmed", 180, "NorthStudio", "IncomingUnit"]]);
  const effect = paired.screenings[0].usages[0];
  assert.deepEqual(effect.periods.map(row => [row.begin, row.end, row.custodian]), [
    [170, 180, "NorthStudio"], [180, 200, "IncomingUnit"],
  ]);
  assert.deepEqual(effect.handover?.confirmations, ["IncomingUnit/handover/Move", "NorthStudio/handover/Move"]);

  const outgoing = await inspectIntake(target, "NorthStudio", "NorthConfirm");
  assert.equal(outgoing.confirmations[0].state, "confirmed");
  assert.deepEqual(outgoing.screenings[0].usages[0].periods.map(row => row.retired),
    [null, "NorthStudio"]);

  const citation = await evidence(target, desk.inputs.manifest, "Across");
  const texts = citation.records.map(row => row.text);
  assert.ok(texts.some(row => row.startsWith("HANDOVER,Move,1")));
  assert.equal(citation.decision.selected, "Across");
  const rows = citation.records.filter(row => row.text.startsWith("HANDOVER"));
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(row.file, "Intake");
  assert.equal((await readSeal(target)).checksum, report.checksum);
});

test("a withdrawn or disagreeing pair is named as the reason a transfer is unusable", async t => {
  const desk = await work([
    incoming("SouthConfirm", 86, [transfer(181)]),
    north("NorthAmend", 88, [["HANDOVER", "Move", "2", "Reeds", "Full", "River",
      "NorthStudio", "IncomingUnit", "180", "Corrected to the agreed minute"]]),
    incoming("SouthAmend", 89, [["HANDOVER", "Move", "2", "Reeds", "Full", "River",
      "NorthStudio", "IncomingUnit", "180", "Corrected to the agreed minute"]]),
  ]);
  t.after(desk.close);
  const disagree = desk.local("disagree.json");
  const first = await issue(desk.inputs, 87, disagree);
  assert.equal(first.report.successions[0].status, "effective_minute_disagrees");
  assert.match(first.report.successions[0].detail, /different effective minutes/);
  assert.equal(first.report.screenings[0].attempts[0].code, "available");
  assert.deepEqual(first.report.screenings[0].attempts[0].handoverProblems?.map(row => row.status),
    ["effective_minute_disagrees"]);

  const corrected = desk.local("corrected.json");
  const second = await issue(desk.inputs, 90, corrected);
  assert.equal(second.report.successions[0].status, "confirmed");
  assert.equal(second.report.successions[0].effective, 180);
  const changes = await compare(disagree, corrected);
  assert.deepEqual(changes.successions.map(row => [row.before?.status ?? null, row.after?.status ?? null]),
    [["effective_minute_disagrees", "confirmed"]]);
  assert.equal(second.report.screenings[0].attempts[0].periods?.[1].custodian, "IncomingUnit");
});

test("withdrawal of one confirmation returns responsibility to the outgoing custodian", async t => {
  const desk = await work([
    incoming("SouthConfirm", 86, [transfer()]),
    incoming("SouthCancel", 92, [["CANCEL", "Move", "2", "handover", "Confirmation withdrawn"]]),
  ]);
  t.after(desk.close);
  const issued = desk.local("pulled.json");
  const report = await issue(desk.inputs, 94, issued);
  assert.equal(report.report.successions[0].status, "withdrawn");
  assert.equal(report.report.successions[0].effective, null);
  const attempt = report.report.screenings[0].attempts[0];
  assert.deepEqual(attempt.periods?.map(row => row.holders.map(item => item.holder).sort()),
    [["CityUnit", "NorthStudio"]]);
  assert.match(attempt.handoverProblems?.[0].detail ?? "", /withdrawn/);
  const intake = await inspectIntake(issued, "IncomingUnit", "SouthCancel");
  assert.equal(intake.filings[0].outcome, "cancelled");
  assert.equal(intake.confirmations[0].state, "withdrawn");
});

test("split and whole reads agree on pairing and on incomplete confirmations", async t => {
  const desk = await work([incoming("SouthConfirm", 86, [transfer()])]);
  t.after(desk.close);
  const whole = await compute({ ...desk.inputs, width: 1024 * 1024 }, 90);
  for (const width of [1, 2, 3, 7, 61]) {
    assert.deepEqual(await compute({ ...desk.inputs, width }, 90), whole);
  }
  // The same holds before the second confirmation is visible: half a pair is
  // reported identically no matter where the reader cut the bytes.
  const half = await compute({ ...desk.inputs, width: 1024 * 1024 }, 85);
  assert.equal(half.successions[0].status, "unpaired");
  for (const width of [1, 5, 4096]) {
    assert.deepEqual(await compute({ ...desk.inputs, width }, 85), half);
  }
  // A delivery cut before its CLOSE line is unusable even if it begins a pair.
  const truncated = desk.bytes.subarray(0, desk.bytes.length - 8);
  await writeFile(desk.local("receipts.csv"), truncated);
  const broken = await compute({ ...desk.inputs, width: 3 }, 90);
  assert.equal(broken.successions.some(row => row.status === "confirmed"), false);
  assert.equal(broken.deliveries.some(row => row.delivery === "SouthConfirm" && row.status === "received"), false);
});

test("a hold outside the transfer still blocks a slot that crosses the change", async t => {
  const desk = await work([
    incoming("SouthConfirm", 86, [transfer()]),
    city("CityPaused", 88, [hold("CityPause", 1, { begin: 185, end: 215 })]),
  ]);
  t.after(desk.close);
  const issued = desk.local("held.json");
  const report = await issue(desk.inputs, 94, issued);
  assert.equal(report.report.successions[0].status, "confirmed");
  const attempt = report.report.screenings[0].attempts[0];
  // 170-200 crosses the change, so the co-holder's hold in River applies even
  // though the incoming custodian has confirmed.
  assert.equal(attempt.code, "held");
  assert.equal(attempt.holds?.[0].origin.partner, "CityUnit");
  // 190-220 is equally covered by the hold, so the request stays refused.
  assert.equal(report.report.screenings[0].outcome, "refused");
  assert.equal(report.report.screenings[0].attempts[1].code, "held");
});
