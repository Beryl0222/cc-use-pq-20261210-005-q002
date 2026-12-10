import { order } from "../rights/check.js";
import { fingerprint, readSeal, type Report } from "./archive.js";

function receiptIdentities(report: Report) {
  const groups = new Map<string, Report["deliveries"]>();
  for (const row of report.deliveries) {
    if (!row.partner || !row.delivery) continue;
    const key = row.partner + "/" + row.delivery;
    const receipts = groups.get(key) ?? [];
    receipts.push(row);
    groups.set(key, receipts);
  }
  return groups;
}

export function intakeChanges(before: Report, after: Report) {
  const oldReceipts = receiptIdentities(before);
  const currentReceipts = receiptIdentities(after);
  const keys = [...new Set([...oldReceipts.keys(), ...currentReceipts.keys()])].sort(order);
  return keys.flatMap(key => {
    const previous = oldReceipts.get(key) ?? [];
    const latest = currentReceipts.get(key) ?? [];
    if (fingerprint(previous) === fingerprint(latest)) return [];
    const summary = (rows: Report["deliveries"]) => rows.map(row => ({
      state: row.status, file: row.file, sha: row.sha, begin: row.start, end: row.end,
    }));
    return [{ receipt: key, previous: summary(previous), latest: summary(latest) }];
  });
}

function findReceipt(report: Report, partner: string, delivery: string) {
  const receipts = report.deliveries.filter(row => row.partner === partner && row.delivery === delivery);
  const findings = report.handovers.flatMap(file => file.findings
    .filter(row => row.partner === partner && row.delivery === delivery)
    .map(row => ({ file: file.file, attached: file.attached, ...row })));
  return { receipts, findings };
}

function listFilings(report: Report, partner: string, delivery: string) {
  return report.filings.filter(row => row.origin.partner === partner && row.origin.delivery === delivery)
    .sort((a, b) => a.received - b.received || order(a.origin.file, b.origin.file) || a.origin.start - b.origin.start);
}

function fromReceipt(report: Report, partner: string, delivery: string) {
  return (origin: { partner: string; delivery: string }) =>
    origin.partner === partner && origin.delivery === delivery;
}

function confirmationRows(report: Report, partner: string, delivery: string) {
  const matches = fromReceipt(report, partner, delivery);
  const rows = report.successions.flatMap(row => row.confirmations
    .filter(item => matches(item.origin))
    .map(item => ({
      reference: item.reference, version: item.version, origin: item.origin,
      film: row.film, edition: row.edition, district: row.district, from: row.from, to: row.to,
      // How the pairing of this confirmation with its counterpart ended.
      state: row.status, effective: row.effective, detail: row.detail,
    })));
  // A withdrawal is part of the pair's history even though it has no
  // confirmation origin of its own.
  const seen = new Set(rows.map(row => row.reference + "/" + row.origin.delivery));
  for (const filing of report.filings.filter(row => matches(row.origin) &&
    row.ref?.includes("/handover/"))) {
    const pair = report.successions.find(row =>
      row.confirmations.some(item => item.reference === filing.ref));
    const key = filing.ref! + "/" + filing.origin.delivery;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      reference: filing.ref!, version: filing.version ?? 0, origin: filing.origin,
      film: pair?.film ?? "", edition: pair?.edition ?? null, district: pair?.district ?? "",
      from: pair?.from ?? "", to: pair?.to ?? "",
      state: pair?.status ?? "unpaired", effective: pair?.effective ?? null,
      detail: pair?.detail ?? filing.detail ?? filing.outcome,
    });
  }
  return rows;
}

function affectedScreenings(report: Report, partner: string, delivery: string) {
  const results = [];
  const matches = fromReceipt(report, partner, delivery);
  for (const screening of report.screenings) {
    const usages = [];
    for (const attempt of screening.attempts) {
      const holds = (attempt.holds ?? []).filter(row => matches(row.origin)).map(row => row.reference);
      const reviewed = (attempt.holders ?? []).flatMap(row => row.candidates.filter(item => matches(item.origin))
        .map(item => item.reference));
      const selected = screening.selected !== attempt.choice ? [] : (attempt.holders ?? [])
        .flatMap(row => row.selected && matches(row.selected.origin) ? [row.selected.reference] : []);
      const cited = (attempt.periods ?? []).filter(period => period.holders.some(row =>
        row.candidates.some(item => matches(item.origin))));
      const transfers = (attempt.handover ? [attempt.handover] : []).filter(row =>
        row.confirmations.some(item => matches(item.origin)));
      const problems = (attempt.handoverProblems ?? []).filter(row =>
        row.confirmations.some(item => matches(item.origin)))
        .map(row => ({ status: row.status, detail: row.detail, confirmations: row.confirmations }));
      // A confirmation alone does not cite a licence, so disclose every
      // period whenever this receipt is what decides the handover.
      const periods = (transfers.length || problems.length ? attempt.periods ?? [] : cited).map(period => ({
        begin: period.begin, end: period.end, custodian: period.custodian, retired: period.retired,
        holders: period.holders.map(row => ({ holder: row.holder, reason: row.reason,
          selected: row.selected?.reference ?? null })),
      }));
      if (holds.length || reviewed.length || selected.length || periods.length || transfers.length || problems.length) {
        usages.push({
          choice: attempt.choice, state: attempt.code, holds, reviewed, selected, periods,
          handover: transfers.length ? {
            from: transfers[0].from, to: transfers[0].to, effective: transfers[0].effective,
            confirmations: transfers[0].confirmations.map(row => row.reference).sort(order),
          } : null,
          problems,
        });
      }
    }
    if (usages.length) results.push({ request: screening.id, outcome: screening.outcome, usages });
  }
  return results;
}

export async function inspectIntake(path: string, partner: string, delivery: string) {
  const { checksum, report } = await readSeal(path);
  const { receipts, findings } = findReceipt(report, partner, delivery);
  const confirmations = confirmationRows(report, partner, delivery);
  if (!receipts.length && !findings.length && !confirmations.length) throw new Error("receipt absent from report");
  return {
    checksum,
    partner,
    delivery,
    cutoff: report.cutoff,
    receipts,
    findings,
    filings: listFilings(report, partner, delivery),
    confirmations,
    screenings: affectedScreenings(report, partner, delivery),
  };
}
