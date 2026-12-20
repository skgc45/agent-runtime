export type LogFields = Record<string, string | number | boolean>;

export function log(event: string, fields: LogFields = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export const reasonOf = (cause: unknown): string => String(cause).slice(0, 200);
