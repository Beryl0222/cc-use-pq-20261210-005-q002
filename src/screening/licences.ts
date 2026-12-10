import type { Origin } from "../exchange/delivery.js";
import { contains, intersects, type Interval } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import { reference, type Grant, type Hold } from "../rights/filings.js";
import type { Registry } from "../rights/register.js";
import type { Confirmation, Succession } from "../rights/succession.js";
import type { Request, Slot } from "./requests.js";

export interface GrantEvidence {
  holder: string;
  reference: string;
  version: number;
  allowance: number;
  used: number;
  origin: Origin;
}

export interface HoldEvidence {
  reference: string;
  version: number;
  origin: Origin;
}

export interface HandoverEvidence {
  film: string;
  edition: string | null;
  district: string;
  from: string;
  to: string;
  effective: number;
  confirmations: Confirmation[];
}

export interface HolderResult {
  holder: string;
  reason: "covered" | "missing" | "window" | "seats" | "exhausted";
  candidates: GrantEvidence[];
  selected?: GrantEvidence;
}

export interface GrantedPeriod extends Interval {
  custodian: string | null;
  retired: string | null;
  holders: HolderResult[];
  available: boolean;
}

export interface Inspection {
  holds: HoldEvidence[];
  holders: HolderResult[];
  handover: HandoverEvidence | null;
  periods: GrantedPeriod[];
  /** Confirmations that mention this scope but cannot be relied on yet. */
  unsettled: Succession[];
}

function key(film: string, edition: string, district: string, purpose: string) {
  return [film, edition, district, purpose].join("/");
}

function group<T extends Grant | Hold>(rows: readonly T[]) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const location = key(row.film, row.edition, row.district, row.use);
    const current = result.get(location) ?? [];
    current.push(row);
    result.set(location, current);
  }
  return result;
}

function grantOrder(a: Grant, b: Grant) {
  return a.end - b.end || b.begin - a.begin || b.seats - a.seats ||
    order(reference(a), reference(b));
}

/** Split an interval at every minute at which responsibility changes. */
export function segments(begin: number, end: number, changes: readonly number[]) {
  const edges = [begin, ...changes.filter(row => row > begin && row < end).sort((a, b) => a - b), end];
  const result: Interval[] = [];
  for (let index = 1; index < edges.length; index++) {
    result.push({ begin: edges[index - 1], end: edges[index] });
  }
  return result;
}

/** Confirmed transfers for a scope, ordered by the minute they take effect. */
function applicable(reviews: readonly Succession[], film: string, edition: string, district: string) {
  return reviews.filter(row => row.status === "confirmed" && row.film === film &&
    row.district === district && (row.edition === null || row.edition === edition) && row.effective !== null)
    .sort((a, b) => (a.effective! - b.effective!) || order(a.from, b.from) || order(a.to, b.to));
}

/**
 * Two confirmations that name different new custodians from the same party at
 * the same minute cannot both be used; neither is silently preferred.
 */
function contested(reviews: readonly Succession[], film: string, edition: string, district: string) {
  const found = new Map<number, string>();
  for (const row of applicable(reviews, film, edition, district)) {
    const previous = found.get(row.effective!);
    if (previous !== undefined && previous !== row.from + ">" + row.to) return true;
    found.set(row.effective!, row.from + ">" + row.to);
  }
  return false;
}

/** The custodian listed for the festival at a minute, following confirmed transfers. */
function owners(holders: readonly string[], changes: readonly Succession[], minute: number) {
  let current = holders.slice();
  for (const change of changes) {
    if (change.effective === null || change.effective > minute) break;
    if (!current.includes(change.from)) return null;
    current = current.filter(holder => holder !== change.from);
    if (!current.includes(change.to)) current.push(change.to);
  }
  return current;
}

/** The last transfer that already took effect at a minute. */
function governing(changes: readonly Succession[], minute: number) {
  let found: Succession | null = null;
  for (const change of changes) {
    if (change.effective === null || change.effective > minute) break;
    found = change;
  }
  return found;
}

export class LicenceDesk {
  private readonly grants: Map<string, Grant[]>;
  private readonly holds: Map<string, Hold[]>;
  private readonly successions: readonly Succession[];
  private readonly usages = new Map<string, number>();

  constructor(registry: Registry) {
    this.grants = group(registry.grants);
    this.holds = group(registry.holds);
    this.successions = registry.successions;
  }

  private evidence(row: Grant): GrantEvidence {
    const ref = reference(row);
    return {
      holder: row.origin.partner,
      reference: ref,
      version: row.version,
      allowance: row.allowance,
      used: this.usages.get(ref) ?? 0,
      origin: row.origin,
    };
  }

  private holder(rows: Grant[], holder: string, slot: Slot, request: Request, period: Interval): HolderResult {
    const scoped = rows.filter(row => row.origin.partner === holder && row.track === request.track);
    const covering = scoped.filter(row => contains(row, period));
    const seating = covering.filter(row => row.seats >= request.seats).sort(grantOrder);
    const viable = seating.map(row => this.evidence(row));
    const selected = viable.find(row => row.used < row.allowance);
    const reason = selected ? "covered" : !scoped.length ? "missing" :
      !covering.length ? "window" : !seating.length ? "seats" : "exhausted";
    return { holder, reason, candidates: (viable.length ? viable : covering.length ?
      covering.map(row => this.evidence(row)) : scoped.map(row => this.evidence(row))),
      ...(selected ? { selected } : {}) };
  }

  inspect(request: Request, slot: Slot): Inspection {
    const location = key(request.film, request.edition, slot.room.district, request.use);
    const available = this.grants.get(location) ?? [];
    const holds = (this.holds.get(location) ?? []).filter(row => intersects(row, slot))
      .map(row => ({ reference: reference(row), version: row.version, origin: row.origin }))
      .sort((a, b) => order(a.reference, b.reference));
    const district = slot.room.district;
    const mentioned = this.successions.filter(row => row.film === request.film &&
      row.district === district && (row.edition === null || row.edition === request.edition));
    const dispute = contested(this.successions, request.film, request.edition, district);
    const unsettled = mentioned.filter(row => row.status !== "confirmed" ||
      (dispute && row.status === "confirmed"));
    const changes = dispute ? [] :
      applicable(this.successions, request.film, request.edition, district);
    const edges = changes.flatMap(row => row.effective === null ? [] : [row.effective]);
    const periods = segments(slot.begin, slot.end, edges).map(period => {
      const owner = governing(changes, period.begin);
      const needed = owners(slot.film.holders, changes, period.begin) ?? slot.film.holders;
      const holders = needed.map(holder => this.holder(available, holder, slot, request, period));
      // The recorded custodian names the side responsible for this period:
      // the outgoing party before the change and the incoming party after it.
      const first = changes[0];
      const recorded = owner ? owner.to :
        first && first.effective !== null && first.effective > period.begin ? first.from : null;
      return {
        begin: period.begin, end: period.end,
        custodian: recorded,
        retired: owner ? owner.from : null,
        holders,
        available: holders.every(row => row.reason === "covered"),
      };
    });
    const crossing = changes.filter(row => row.effective !== null &&
      row.effective > slot.begin && row.effective <= slot.end);
    const decisive = crossing.length ? crossing[crossing.length - 1] : governing(changes, slot.begin);
    const handover: HandoverEvidence | null = decisive && decisive.effective !== null ? {
      film: decisive.film, edition: decisive.edition, district: decisive.district,
      from: decisive.from, to: decisive.to, effective: decisive.effective,
      confirmations: decisive.confirmations,
    } : null;
    return { holds, holders: collapse(periods), handover, periods, unsettled };
  }

  commit(holders: HolderResult[]) {
    const selected = holders.map(row => row.selected)
      .filter((row): row is GrantEvidence => !!row);
    const references = new Map<string, GrantEvidence>();
    for (const row of selected) references.set(row.reference, row);
    if ([...references.values()].some(row =>
      (this.usages.get(row.reference) ?? 0) !== row.used || row.used >= row.allowance)) {
      throw new Error("licence accounting changed before commitment");
    }
    for (const row of references.values()) {
      this.usages.set(row.reference, row.used + 1);
    }
  }

  usage() {
    return [...this.usages].sort(([a], [b]) => order(a, b))
      .map(([reference, count]) => ({ reference, count }));
  }
}

/** One result per holder, preferring a licence that covers the whole slot. */
function collapse(periods: GrantedPeriod[]) {
  const found = new Map<string, HolderResult>();
  for (const period of periods) for (const row of period.holders) {
    const prior = found.get(row.holder);
    if (!prior) found.set(row.holder, row);
    else if (!prior.selected && row.selected) found.set(row.holder, row);
  }
  return [...found.values()].sort((a, b) => order(a.holder, b.holder));
}
