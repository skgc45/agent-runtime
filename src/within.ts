/** アプリの口を待つ長さ。返らないまま待つと、同じ会話の次の回まで塞がる */
export const APP_TIMEOUT_MS = 5 * 60_000;

/** 返らない約束を待ち続けない */
export async function within<T>(work: Promise<T>, ms = APP_TIMEOUT_MS, error?: Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(error ?? new Error(`${ms}ms で返らない`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
