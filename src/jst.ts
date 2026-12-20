export const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 日本時間の月（YYYYMM） */
export const jstMonth = (at: number): string =>
  new Date(at + JST_OFFSET_MS).toISOString().slice(0, 7).replace("-", "");
