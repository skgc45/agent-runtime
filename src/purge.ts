import { livePrefixes, monthOf } from "./prefix.ts";
import type { SqlExec } from "./ledger.ts";

export type PurgeRun = { request_id: string; pi_conv: number | null; month: string; first_json: string | null };

/**
 * pi の表から、これらの回が使った会話を消す。pi に会話を消す口が無いので、行を直接消す。
 * 会話が動いていないことは、呼ぶ側が確かめる。pi の版を上げるときは、表の形が変わっていないかを見る
 */
export async function purgeConversations(tx: SqlExec, runs: PurgeRun[]): Promise<void> {
  for (const prefix of await livePrefixes(tx)) {
    const table = (name: string) => `"${prefix}${name}"`;
    const ids = new Set<number>();
    for (const run of runs) {
      const rows = await tx.all<{ id: number }>(
        `select conversation_id as id from ${table("submissions")} where request_id = ?`,
        run.request_id,
      );
      for (const { id } of rows) ids.add(id);
      if (run.month !== monthOf(prefix)) continue;
      if (run.pi_conv !== null) ids.add(run.pi_conv);
      const first = run.first_json === null ? null : (JSON.parse(run.first_json) as { pi_conv: number | null }).pi_conv;
      if (first !== null) ids.add(first);
    }
    for (const id of ids) {
      const tasks = `select id from ${table("tasks")} where conversation_id = ?`;
      const documents = `select id from ${table("documents")} where (scope_kind = 'conversation' and owner_id = ?) or (scope_kind = 'task' and owner_id in (${tasks}))`;
      await tx.run(`delete from ${table("document_revisions")} where document_id in (${documents})`, id, id);
      await tx.run(`delete from ${table("documents")} where id in (${documents})`, id, id);
      for (const name of ["entries", "submissions", "tasks"]) {
        await tx.run(`delete from ${table(name)} where conversation_id = ?`, id);
      }
      await tx.run(`delete from ${table("conversations")} where id = ?`, id);
    }
  }
}
