/**
 * One advertisement, as the board list shows it.
 *
 * Ported from `advert_record()` and `worth_reporting()` in ESP32-Tools'
 * `backend/otad/bleota.py` (1.5.0), which the desktop's live board list and
 * its one-shot scan both go through. Pure, so the matching rules - the part
 * that decides whether a board is on the list at all - are unit-tested.
 */
import { SVC_UUID } from './protocol';

/** What a scan callback hands over, whichever library produced it. */
export interface Advert {
  id: string;
  /** The name in this advertisement packet, if it carried one. */
  localName?: string | null;
  /** The name the stack has cached for the device. */
  name?: string | null;
  serviceUUIDs?: string[] | null;
  rssi?: number | null;
}

export interface AdvertRecord {
  id: string;
  name: string;
  rssi: number | null;
  /** Advertises the OTA service, or carries the name being looked for. */
  match: boolean;
  uuids: string[];
}

const SVC = SVC_UUID.toLowerCase();

/**
 * One advertisement as a record, carrying forward what an earlier one said.
 *
 * A device matches when its name is the one being looked for, or when it
 * advertises the OTA service UUID - a board whose name was truncated in this
 * particular packet is still the board. Advertisements alternate between
 * packets, so what the last record (`prev`) said is kept when this one
 * leaves it out: a name, and having once shown the OTA service.
 */
export function advertRecord(
  adv: Advert,
  want: string | null | undefined,
  prev?: AdvertRecord | null
): AdvertRecord {
  let name = adv.localName || adv.name || '';
  if (prev?.name && !name) name = prev.name;
  let uuids = (adv.serviceUUIDs ?? []).map((u) => u.toLowerCase());
  if (prev?.uuids.includes(SVC)) uuids = [...new Set([...uuids, SVC])].sort();
  return {
    id: adv.id,
    name,
    rssi: adv.rssi ?? null,
    match: (!!want && name === want) || uuids.includes(SVC),
    uuids,
  };
}

/**
 * Has this device changed enough since `prev` to tell the UI again?
 *
 * Every advertisement carries a slightly different RSSI, so a naive equality
 * check would republish each device several times a second. The same name,
 * match and services, within 8 dB, inside `everyMs` of the last report: not
 * news. The live list passes its heartbeat here, so a board still in range is
 * still announced every few seconds.
 */
export function worthReporting(
  prev: AdvertRecord | null | undefined,
  rec: AdvertRecord,
  now: number,
  prevT: number,
  everyMs = 2_000
): boolean {
  if (!prev) return true;
  const same =
    prev.name === rec.name &&
    prev.match === rec.match &&
    prev.uuids.join(',') === rec.uuids.join(',');
  const drift = Math.abs((prev.rssi ?? 0) - (rec.rssi ?? 0));
  return !(same && drift < 8 && now - prevT < everyMs);
}
