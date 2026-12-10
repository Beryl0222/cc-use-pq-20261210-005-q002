import type { Origin } from "../exchange/delivery.js";
import { order } from "./check.js";
import type { HandoverFiling } from "./filings.js";

export interface Confirmation {
  partner: string;
  reference: string;
  version: number;
  effective: number;
  origin: Origin;
}

export type SuccessionStatus =
  | "confirmed"
  | "unpaired"
  | "effective_minute_disagrees"
  | "withdrawn"
  | "misattributed"
  | "ambiguous";

export interface Succession {
  film: string;
  edition: string | null;
  district: string;
  from: string;
  to: string;
  effective: number | null;
  /** The minute the second confirmation was received. */
  confirmedAt: number | null;
  status: SuccessionStatus;
  detail: string;
  confirmations: Confirmation[];
}

export interface Side {
  latest: HandoverFiling;
  live: boolean;
}

export function handoverKey(row: Pick<HandoverFiling, "film" | "edition" | "district" | "from" | "to">) {
  return [row.film, row.edition ?? "*", row.district, row.from, row.to].join("/");
}

function confirmation(side: Side): Confirmation {
  return {
    partner: side.latest.origin.partner,
    reference: [side.latest.origin.partner, "handover", side.latest.key].join("/"),
    version: side.latest.version,
    effective: side.latest.effective,
    origin: side.latest.origin,
  };
}

/**
 * Pair the confirmations that are still live at the evaluation cutoff.
 *
 * A transfer is only usable when the outgoing and the incoming custodian have
 * each filed a confirmation for the same scope and both name the same
 * effective minute.  Everything else is reported with a reason: a single
 * confirmation (including one whose counterpart has not yet arrived), a
 * withdrawn confirmation, disagreeing content or a confirmation filed by a
 * party that is not one of the two named custodians.
 */
export function reviewSuccessions(sides: Side[]): Succession[] {
  const pairs = new Map<string, Side[]>();
  for (const side of sides) {
    const key = handoverKey(side.latest);
    const rows = pairs.get(key) ?? [];
    rows.push(side);
    pairs.set(key, rows);
  }
  const reviews: Succession[] = [];
  for (const [key, rows] of pairs) {
    const latest = rows[0].latest;
    const known = rows.filter(row => row.live);
    const confirmations = rows.map(confirmation)
      .sort((a, b) => order(a.reference, b.reference) || a.version - b.version);
    const base = {
      film: latest.film, edition: latest.edition, district: latest.district,
      from: latest.from, to: latest.to, confirmations,
    };
    const byPartner = new Map<string, Side[]>();
    for (const row of known) {
      const partner = row.latest.origin.partner;
      byPartner.set(partner, [...(byPartner.get(partner) ?? []), row]);
    }
    const outgoing = byPartner.get(latest.from) ?? [];
    const incoming = byPartner.get(latest.to) ?? [];
    const stray = [...byPartner.keys()].filter(partner => partner !== latest.from && partner !== latest.to);
    const rejection = (status: SuccessionStatus, detail: string): Succession =>
      ({ ...base, effective: null, confirmedAt: null, status, detail });
    if (stray.length) {
      reviews.push(rejection("misattributed",
        "confirmation filed by " + stray.sort(order).join(", ") + " rather than the named custodians"));
      continue;
    }
    if (outgoing.length > 1 || incoming.length > 1 || byPartner.size > 2) {
      reviews.push(rejection("ambiguous", "more than one live confirmation from the same custodian"));
      continue;
    }
    if (!known.length) {
      reviews.push(rejection("withdrawn", "both confirmations were withdrawn before this cutoff"));
      continue;
    }
    if (!outgoing.length || !incoming.length) {
      const present = [...byPartner.keys()].sort(order).join(", ") || "none";
      const withdrawn = rows.some(row => !row.live);
      reviews.push(rejection(withdrawn ? "withdrawn" : "unpaired",
        (withdrawn ? "the other confirmation was withdrawn; " : "") +
        "confirmations received from " + present + "; both custodians must confirm before the change can be used"));
      continue;
    }
    const outgoingMinute = outgoing[0].latest.effective;
    const incomingMinute = incoming[0].latest.effective;
    if (outgoingMinute !== incomingMinute) {
      reviews.push(rejection("effective_minute_disagrees",
        "custodians name different effective minutes " + outgoingMinute + " and " + incomingMinute));
      continue;
    }
    reviews.push({
      ...base,
      effective: outgoingMinute,
      confirmedAt: Math.max(outgoing[0].latest.received, incoming[0].latest.received),
      status: "confirmed",
      detail: "both custodians confirm the change at minute " + outgoingMinute,
    });
    void key;
  }
  return reviews.sort((a, b) => order(handoverKey(a), handoverKey(b)));
}

/** The most specific confirmed succession covering a screening. */
export function successionFor(reviews: readonly Succession[], film: string, edition: string, district: string) {
  const matching = reviews.filter(row => row.status === "confirmed" && row.film === film &&
    row.district === district && (row.edition === null || row.edition === edition) && row.effective !== null);
  if (!matching.length) return null;
  const specific = matching.filter(row => row.edition !== null);
  const chosen = specific.length ? specific : matching;
  return chosen.length === 1 ? chosen[0] : null;
}

/** Whether two confirmed transfers for one scope claim different new custodians. */
export function successionConflict(reviews: readonly Succession[], film: string, edition: string, district: string) {
  const matching = reviews.filter(row => row.status === "confirmed" && row.film === film &&
    row.district === district && (row.edition === null || row.edition === edition) && row.effective !== null);
  const specific = matching.filter(row => row.edition !== null);
  const chosen = specific.length ? specific : matching;
  return new Set(chosen.map(row => row.effective + ">" + row.from + ">" + row.to)).size > 1;
}
