import type { Entry, Origin } from "../exchange/delivery.js";
import { id,integer,words } from "./check.js";
import { interval,use,type Interval,type Use } from "./catalogue.js";

interface Revision {
  key:string;
  version:number;
  received:number;
  origin:Origin;
}

export interface Grant extends Revision,Interval {
  kind:"grant";
  film:string;
  edition:string;
  district:string;
  track:string;
  use:Use;
  seats:number;
  allowance:number;
  note:string;
}

export interface Hold extends Revision,Interval {
  kind:"hold";
  film:string;
  edition:string;
  district:string;
  use:Use;
  note:string;
}

/**
 * A confirmation of a change of custodian for a film in one district.
 *
 * Both the outgoing and the incoming custodian file a confirmation.  The two
 * confirmations are paired by their scope (film, edition, district, from and
 * to) and must agree on the minute at which responsibility changes.  A filing
 * is only ever one half of the pair; see succession.ts.
 *
 * Rows have one of these shapes (after the row type, key and revision):
 *   HANDOVER, film, district, from, to, effective, note
 *   HANDOVER, film, edition, district, from, to, effective, note
 * An empty edition cell means every edition of the film.
 */
export interface HandoverFiling extends Revision {
  kind:"handover";
  film:string;
  edition:string|null;
  district:string;
  from:string;
  to:string;
  effective:number;
  note:string;
}

export interface Cancel extends Revision {
  kind:"cancel";
  target:"grant"|"hold"|"handover";
  reason:string;
}

export type Filing=Grant|Hold|HandoverFiling|Cancel;

const handoverKinds=new Set(["HANDOVER","TRANSFER","SUCCESSION","CONFIRM"]);

function handoverEdition(value:string) {
  if (value===""||value==="*"||value==="ALL") return null;
  return id(value,"edition");
}

export function filing(item:Entry,received:number):Filing {
  const [kind,key,version,...cells]=item.cells;
  const base={key:id(key,"filing id"),version:integer(version,"version",1,99999),origin:item.origin,received};
  if (kind==="GRANT"&&cells.length===10) {
    const [film,edition,district,track,purpose,begin,end,seats,allowance,note]=cells;
    return {...base,kind:"grant",film:id(film,"film"),edition:id(edition,"edition"),district:id(district,"district"),
      track:id(track,"track"),use:use(purpose),...interval(begin,end),seats:integer(seats,"seats",1,10000),
      allowance:integer(allowance,"allowance",1,999),note:words(note,"reason")};
  }
  if (kind==="HOLD"&&cells.length===7) {
    const [film,edition,district,purpose,begin,end,note]=cells;
    return {...base,kind:"hold",film:id(film,"film"),edition:id(edition,"edition"),district:id(district,"district"),
      use:use(purpose),...interval(begin,end),note:words(note,"reason")};
  }
  if (typeof kind==="string"&&handoverKinds.has(kind)&&(cells.length===6||cells.length===7)) {
    if (cells.length===6) {
      const [film,district,from,to,effective,note]=cells;
      return {...base,kind:"handover",film:id(film,"film"),edition:null,district:id(district,"district"),
        from:id(from,"outgoing custodian"),to:id(to,"incoming custodian"),
        effective:integer(effective,"handover effective minute",0,999999),note:words(note,"reason")};
    }
    const [film,edition,district,from,to,effective,note]=cells;
    return {...base,kind:"handover",film:id(film,"film"),edition:handoverEdition(edition),
      district:id(district,"district"),from:id(from,"outgoing custodian"),to:id(to,"incoming custodian"),
      effective:integer(effective,"handover effective minute",0,999999),note:words(note,"reason")};
  }
  if (kind==="CANCEL"&&cells.length===2) {
    const [target,reason]=cells;
    if (target!=="grant"&&target!=="hold"&&target!=="handover") throw new Error("unrecognized cancellation target");
    return {...base,kind:"cancel",target,reason:words(reason,"reason")};
  }
  throw new Error("unrecognized filing shape");
}

export function reference(row:Filing) {
  return [row.origin.partner,row.kind==="cancel"?row.target:row.kind,row.key].join("/");
}

export function scope(row:Grant|Hold) {
  return [row.film,row.edition,row.district,row.use].join("/");
}

export function handoverScope(row:HandoverFiling) {
  return [row.film,row.edition??"*",row.district,row.from,row.to].join("/");
}

export function handoverPair(row:HandoverFiling) {
  return [row.film,row.edition??"*",row.district,row.from,row.to].join("/");
}
