import type { Wake } from "@earendil-works/pi-durable";
import { JST_OFFSET_MS, jstMonth } from "./jst.ts";
import type { SqlExec } from "./ledger.ts";

const KEEP_MONTHS = 3;
const HEARTBEAT_MS = 60_000;

const NAME_RE = /^(pi_(\d{4})(\d{2})_)\w+$/;

export const prefixOfMonth = (month: string): string => `pi_${month}_`;

export const monthPrefix = (now: number): string => prefixOfMonth(jstMonth(now));

export const monthOf = (prefix: string): string => prefix.slice(3, 9);

function ordinalOf(prefix: string): number | null {
  const hit = /^pi_(\d{4})(\d{2})_$/.exec(prefix);
  return hit ? Number(hit[1]) * 12 + Number(hit[2]) - 1 : null;
}

const nowOrdinal = (now: number) => ordinalOf(monthPrefix(now)) as number;

/** 月 M の接頭辞は、M+3 の月に入ったら消す */
export function expiredPrefixes(prefixes: string[], now: number): string[] {
  const limit = nowOrdinal(now) - KEEP_MONTHS;
  return prefixes.filter((p) => (ordinalOf(p) ?? Infinity) <= limit);
}

/** 会話と同じ期限を過ぎた月（YYYYMM） */
export const expiredMonths = (months: string[], now: number): string[] =>
  months.filter((m) => expiredPrefixes([prefixOfMonth(m)], now).length > 0);

const monthStart = (ord: number): number =>
  Date.UTC(Math.floor(ord / 12), ord % 12, 1) - JST_OFFSET_MS;

/** 生きている接頭辞のうち、最初に消す時期になる時刻（ミリ秒）。無ければ null */
export function nextExpiry(prefixes: string[], now: number): number | null {
  const live = prefixes.flatMap((p) => {
    const o = ordinalOf(p);
    return o === null || expiredPrefixes([p], now).length > 0 ? [] : [o];
  });
  return live.length === 0 ? null : monthStart(Math.min(...live) + KEEP_MONTHS);
}

/** 実行中の見張り、pi の眠りが明ける時刻、控えの片づけ、次に表を消す時刻のいちばん早いもの */
export function alarmAt(o: {
  wake: Wake;
  now: number;
  prefixes: string[];
  due: number | null;
}): number | null {
  const times = [
    o.wake.active ? o.now + HEARTBEAT_MS : null,
    o.wake.at ?? null,
    o.due,
    nextExpiry(o.prefixes, o.now),
  ].filter((t): t is number => t !== null);
  return times.length === 0 ? null : Math.min(...times);
}

async function tableNames(db: SqlExec): Promise<string[]> {
  const rows = await db.all<{ name: string }>(
    "select name from sqlite_master where type = 'table' and name like 'pi\\_%' escape '\\'",
  );
  return rows.map((r) => r.name).filter((n) => NAME_RE.test(n));
}

const prefixesOf = (names: string[]): string[] => [
  ...new Set(names.map((n) => (NAME_RE.exec(n) as RegExpExecArray)[1] as string)),
];

export const livePrefixes = async (db: SqlExec): Promise<string[]> =>
  prefixesOf(await tableNames(db));

/** 期限の過ぎた接頭辞の表を落とす。索引は表と一緒に消える。落とした接頭辞を返す */
export async function dropExpired(db: SqlExec, now: number): Promise<string[]> {
  const names = await tableNames(db);
  const dead = expiredPrefixes(prefixesOf(names), now);
  for (const name of names) {
    if (dead.some((p) => name.startsWith(p))) await db.exec(`drop table if exists "${name}"`);
  }
  return dead;
}
