import type { Wait } from "./approval.ts";
import { JST_OFFSET_MS, jstMonth } from "./jst.ts";
import { expiredMonths, prefixOfMonth } from "./prefix.ts";
import { purgeConversations } from "./purge.ts";
import type {
  Approval,
  AskResult,
  RunFilter,
  RunView,
  Shape,
  ToolFailure,
  TraceCall,
  Turn,
  UsageNumbers,
  UsageReport,
} from "./types.ts";
import type { UsageRow } from "./usage.ts";

type Value = string | number | null;

export type SqlExec = {
  exec(sql: string): Promise<void>;
  run(sql: string, ...params: Value[]): Promise<void>;
  runCounted(sql: string, ...params: Value[]): Promise<number>;
  get<T extends object>(sql: string, ...params: Value[]): Promise<T | undefined>;
  all<T extends object>(sql: string, ...params: Value[]): Promise<T[]>;
};

export type SqlDb = SqlExec & {
  transaction<T>(callback: (tx: SqlExec) => Promise<T>): Promise<T>;
};

// budget_left は notes_json の前の形。列は落とさず、前の版で始めた回の再開でだけ読む
const SCHEMA = [
  `create table if not exists rt_conversation (
    id text primary key, pi_id integer not null, prefix text not null, shape text not null, last_at integer not null
  )`,
  `create table if not exists rt_run (
    request_id text primary key,
    conv_key text not null, pi_conv integer, submission_id integer,
    kind text not null, run_id text not null, month text not null,
    attempt integer not null,
    status text not null,
    started_at integer not null, finished_at integer,
    gate_json text, gate_state text,
    budget_left integer not null, responses integer not null default 0,
    result_json text
  )`,
  "create index if not exists rt_run_conv on rt_run (conv_key)",
  `create table if not exists rt_call (
    run_id text not null, call_id text not null, seq integer not null,
    name text not null, input_json text not null, result text not null,
    primary key (run_id, call_id)
  )`,
  `create table if not exists turn (
    conv_key text not null, seq integer not null, month text not null,
    at integer not null, role text not null,
    text text not null, flags text, request_id text,
    primary key (conv_key, seq)
  )`,
  `create table if not exists usage_event (
    id integer primary key autoincrement,
    at integer not null, month text not null,
    run_id text not null, kind text not null, attempt integer not null,
    model text not null,
    input integer not null, output integer not null,
    cache_read integer not null, cache_write integer not null,
    cost_usd real not null,
    reserved integer not null default 0
  )`,
  `create table if not exists rt_approval (
    run_id text not null, attempt integer not null, call_id text not null,
    request_id text not null, conv_key text not null, month text not null,
    task_id integer not null, name text not null, input_json text not null, reason text not null,
    asked_at integer not null, expires_at integer not null,
    decision integer, note text, decided_at integer,
    primary key (run_id, attempt, call_id)
  )`,
  "create index if not exists rt_approval_conv on rt_approval (conv_key)",
  "create index if not exists usage_month on usage_event (month)",
  "create index if not exists usage_run on usage_event (run_id)",
];

const ADDED_INDEXES = [
  "create index if not exists rt_run_parent on rt_run (parent_run)",
  "create index if not exists usage_sub on usage_event (sub_run)",
];

const ADDED: Record<string, Record<string, string>> = {
  rt_run: {
    context_json: "text",
    notes_json: "text",
    once: "integer not null default 0",
    retry_model: "text",
    notify_due: "integer",
    unsent: "integer not null default 0",
    halted: "integer not null default 0",
    gate_error: "text",
    retrying: "integer not null default 0",
    first_json: "text",
    parent_run: "text",
    forget: "integer not null default 0",
    output: "text",
  },
  rt_call: { failed: "integer not null default 0", unhooked: "integer not null default 0" },
  usage_event: { source: "text not null default 'model'", sub_run: "text" },
};

/** 1行の上限は、公式文書では 8MB だが、2026年7月の workerd は 2MB で断る。低い方に、ほかの列の余裕を見た値 */
export const MAX_STORED_BYTES = 1_500_000;
/** 大きすぎて控えに残せなかった道具の結果 */
export const TOO_LONG = "（長すぎるため残していません）";

/** afterTool を通す前に回が終わった道具の結果 */
export const UNHOOKED = "（仕上げる前に止まったため残していません）";

/** 1件が読めないために、保存ごと開けなくしない */
const inputOf = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

export const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const PAGE = 50;
const PAGE_MAX = 200;
const pageOf = (limit = PAGE): number => Math.min(Math.max(Math.trunc(limit), 1), PAGE_MAX);

const RESULT_KEEP_MS = 60 * 60_000;
const NOTIFY_MIN_MS = 60_000;
const NOTIFY_MAX_MS = 60 * 60_000;

export type ConvRow = { id: string; piId: number; prefix: string; shape: string; lastAt: number };

export type RunRow = {
  request_id: string;
  conv_key: string;
  pi_conv: number | null;
  submission_id: number | null;
  kind: string;
  run_id: string;
  month: string;
  attempt: number;
  status: "running" | "done" | "error";
  started_at: number;
  finished_at: number | null;
  budget_left: number;
  responses: number;
  gate_json: string | null;
  gate_state: string | null;
  result_json: string | null;
  context_json: string | null;
  notes_json: string | null;
  once: number;
  retry_model: string | null;
  notify_due: number | null;
  /** pi に渡す前に落ちた。モデルは呼ばれていないので、聞き直されたら最初から走る */
  unsent: number;
  /** 使う人が止めた。落ちて開き直しても、続きを走らせない */
  halted: number;
  /** review が投げた理由。開き直しても、確かめていない答えを通さない */
  gate_error: string | null;
  /** 1回目の判定が済み、やり直しの準備に入った */
  retrying: number;
  /** やり直しが pi に届くまで取っておく、1回目の控え（FirstTry） */
  first_json: string | null;
  /** 道具が delegate で頼んだ回なら、頼んだ側の run_id */
  parent_run: string | null;
  /** 会話を消すと言われた。締まって通知が届いたら、行ごと消す */
  forget: number;
  /** 頼まれた答えの形の名前 */
  output: string | null;
};

export type ApprovalRow = {
  run_id: string;
  attempt: number;
  call_id: string;
  request_id: string;
  task_id: number;
  name: string;
  input_json: string;
  reason: string;
  asked_at: number;
  expires_at: number;
  /** 1 は承認、0 は断り。null はまだ */
  decision: number | null;
  note: string | null;
  decided_at: number | null;
};

const approvalOf = (r: ApprovalRow): Approval => ({
  requestId: r.request_id,
  runId: r.run_id,
  callId: r.call_id,
  name: r.name,
  input: inputOf(r.input_json) as object,
  reason: r.reason,
  askedAt: r.asked_at,
  expiresAt: r.expires_at,
});

/** forget の 1 は印だけ、2 は本文を消して通知を待っている */
const LEFTOVER = "((forget = 1 and status <> 'running') or (forget = 2 and notify_due is null))";

type FirstTry = Pick<RunRow, "pi_conv" | "submission_id" | "responses" | "notes_json" | "gate_state"> & {
  conversation: ConvRow | null;
};

/** やり直しが届くまで、1回目の道具の控えを置いておく run_id */
const firstCalls = (runId: string): string => `${runId}:first`;

export type Claim = { state: "new" } | { state: "conflict" } | { state: "exists"; row: RunRow };

/** subRun は、runId の回の道具が頼んだ回 */
export type UsageOwner = { runId: string; kind: string; attempt: number; subRun?: string | null };

type NewTurn = {
  convKey: string;
  month: string;
  now: number;
  role: "user" | "assistant";
  text: string;
  flags: string[];
  requestId: string;
};

async function addTurn(tx: SqlExec, a: NewTurn): Promise<void> {
  await tx.run(
    `insert into turn (conv_key, seq, month, at, role, text, flags, request_id)
     values (?, (select coalesce(max(seq), 0) + 1 from turn where conv_key = ?), ?, ?, ?, ?, ?, ?)`,
    a.convKey,
    a.convKey,
    a.month,
    a.now,
    a.role,
    a.text,
    a.flags.length === 0 ? null : JSON.stringify(a.flags),
    a.requestId,
  );
}

async function conversationOf(db: SqlExec, id: string): Promise<ConvRow | undefined> {
  const r = await db.get<{ pi_id: number; prefix: string; shape: string; last_at: number }>(
    "select pi_id, prefix, shape, last_at from rt_conversation where id = ?",
    id,
  );
  return r && { id, piId: r.pi_id, prefix: r.prefix, shape: r.shape, lastAt: r.last_at };
}

function putConversation(db: SqlExec, row: ConvRow): Promise<void> {
  return db.run(
    `insert into rt_conversation (id, pi_id, prefix, shape, last_at) values (?, ?, ?, ?, ?)
     on conflict (id) do update set pi_id = excluded.pi_id, prefix = excluded.prefix, shape = excluded.shape, last_at = excluded.last_at`,
    row.id,
    row.piId,
    row.prefix,
    row.shape,
    row.lastAt,
  );
}

/** Durable Object の SQLite に持つ、回・会話・使用量の控え */
export class RunLedger {
  readonly #db: SqlDb;

  constructor(db: SqlDb) {
    this.#db = db;
  }

  async init(): Promise<void> {
    for (const sql of SCHEMA) await this.#db.exec(sql);
    for (const [table, columns] of Object.entries(ADDED)) {
      const rows = await this.#db.all<{ name: string }>(`pragma table_info(${table})`);
      const have = new Set(rows.map((r) => r.name));
      for (const [name, type] of Object.entries(columns)) {
        if (!have.has(name)) await this.#db.exec(`alter table ${table} add column ${name} ${type}`);
      }
    }
    for (const sql of ADDED_INDEXES) await this.#db.exec(sql);
  }

  conversation(id: string): Promise<ConvRow | undefined> {
    return conversationOf(this.#db, id);
  }

  putConversation(row: ConvRow): Promise<void> {
    return putConversation(this.#db, row);
  }

  deleteConversation(id: string): Promise<void> {
    return this.#db.run("delete from rt_conversation where id = ?", id);
  }

  async dropPrefixes(prefixes: string[]): Promise<void> {
    for (const p of prefixes) {
      await this.#db.run("delete from rt_conversation where prefix = ?", p);
    }
  }

  /** 同じ requestId の2回目と、同じ会話のキーを別の種類で使うことを、ここで1度に見る */
  claim(a: {
    requestId: string;
    convKey: string;
    kind: string;
    runId: string;
    now: number;
    context: object;
    notes: object;
    once: boolean;
    parentRun?: string | null;
    output?: string | null;
  }): Promise<Claim> {
    return this.#db.transaction(async (tx): Promise<Claim> => {
      const row = await tx.get<RunRow>("select * from rt_run where request_id = ?", a.requestId);
      if (row && (row.conv_key !== a.convKey || row.kind !== a.kind)) return { state: "conflict" };
      if (row && (row.unsent === 0 || row.status === "running")) return { state: "exists", row };
      if (row) {
        await tx.run("delete from turn where request_id = ?", a.requestId);
        // まだ届いていない前の通知は、番号を空けて残す。同じ runId なら、聞き直した回の通知が代わりになる
        if (row.notify_due !== null && row.run_id !== a.runId) {
          await tx.run(
            "update rt_run set request_id = ?, unsent = 0 where request_id = ?",
            `${a.requestId}#${row.run_id}`,
            a.requestId,
          );
        } else await tx.run("delete from rt_run where request_id = ?", a.requestId);
      }
      const other = await tx.get(
        "select 1 as hit from rt_run where conv_key = ? and kind <> ? limit 1",
        a.convKey,
        a.kind,
      );
      if (other) return { state: "conflict" };
      await tx.run(
        `insert into rt_run (request_id, conv_key, kind, run_id, month, attempt, status, started_at, budget_left, context_json, notes_json, once, parent_run, output)
         values (?, ?, ?, ?, ?, 1, 'running', ?, 0, ?, ?, ?, ?, ?)`,
        a.requestId,
        a.convKey,
        a.kind,
        a.runId,
        jstMonth(a.now),
        a.now,
        JSON.stringify(a.context),
        JSON.stringify(a.notes),
        a.once ? 1 : 0,
        a.parentRun ?? null,
        a.output ?? null,
      );
      return { state: "new" };
    });
  }

  run(requestId: string): Promise<RunRow | undefined> {
    return this.#db.get<RunRow>("select * from rt_run where request_id = ?", requestId);
  }

  running(): Promise<RunRow[]> {
    return this.#db.all<RunRow>(
      "select * from rt_run where status = 'running' order by started_at, rowid",
    );
  }

  /** pi に渡す前の控え。もう締めてある回なら false */
  begin(
    requestId: string,
    a: {
      piConv: number;
      month: string;
      convKey: string;
      /** turn に残す問い。残さないなら null */
      text: string | null;
      gate: object | null;
      now: number;
    },
  ): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      const n = await tx.runCounted(
        "update rt_run set pi_conv = ?, month = ?, gate_json = ? where request_id = ? and status = 'running'",
        a.piConv,
        a.month,
        a.gate === null ? null : JSON.stringify(a.gate),
        requestId,
      );
      if (n === 0) return false;
      if (a.text !== null) {
        await addTurn(tx, { ...a, text: a.text, role: "user", flags: [], requestId });
      }
      return true;
    });
  }

  markRetrying(requestId: string): Promise<void> {
    return this.#db.run("update rt_run set retrying = 1 where request_id = ?", requestId);
  }

  /** 上のモデルでのやり直しの控え。1回目の分は、やり直しが pi に届くまで脇に置く。もう締めてある回なら false */
  beginRetry(
    requestId: string,
    a: { piConv: number; attempt: number; notes: object; model: string },
  ): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      const row = await tx.get<RunRow>("select * from rt_run where request_id = ?", requestId);
      if (!row) return false;
      const { pi_conv, submission_id, responses, notes_json, gate_state } = row;
      const conversation = (await conversationOf(tx, row.conv_key)) ?? null;
      const first: FirstTry = { pi_conv, submission_id, responses, notes_json, gate_state, conversation };
      const n = await tx.runCounted(
        `update rt_run set first_json = ?, pi_conv = ?, submission_id = null, attempt = ?, responses = 0, notes_json = ?, retry_model = ?, gate_state = null
         where request_id = ? and status = 'running'`,
        JSON.stringify(first),
        a.piConv,
        a.attempt,
        JSON.stringify(a.notes),
        a.model,
        requestId,
      );
      if (n === 0) return false;
      await tx.run(
        "update rt_call set run_id = ? where run_id = ?",
        firstCalls(row.run_id),
        row.run_id,
      );
      return true;
    });
  }

  /** pi に届かなかったやり直しを無かったことにし、1回目が終わったところへ戻す */
  undoRetry(row: RunRow): Promise<RunRow> {
    return this.#db.transaction(async (tx) => {
      const { conversation, ...first } = JSON.parse(row.first_json as string) as FirstTry;
      await tx.run(
        `update rt_run set first_json = null, retry_model = null, attempt = 1,
           pi_conv = ?, submission_id = ?, responses = ?, notes_json = ?, gate_state = ?
         where request_id = ?`,
        first.pi_conv,
        first.submission_id,
        first.responses,
        first.notes_json,
        first.gate_state,
        row.request_id,
      );
      await tx.run(
        "update rt_call set run_id = ? where run_id = ?",
        row.run_id,
        firstCalls(row.run_id),
      );
      if (conversation) await putConversation(tx, conversation);
      return { ...row, ...first, first_json: null, retry_model: null, attempt: 1 };
    });
  }

  saveGate(requestId: string, state: object): Promise<void> {
    return this.#db.run(
      "update rt_run set gate_state = ? where request_id = ? and status = 'running'",
      JSON.stringify(state),
      requestId,
    );
  }

  saveGateError(requestId: string, reason: string): Promise<void> {
    return this.#db.run(
      "update rt_run set gate_error = ? where request_id = ? and status = 'running'",
      reason,
      requestId,
    );
  }

  markUnsent(requestId: string): Promise<void> {
    return this.#db.run("update rt_run set unsent = 1 where request_id = ?", requestId);
  }

  /** 止めたことを、この回が頼んだ回の分まで控える。もう締めてある回なら false */
  async halt(requestId: string): Promise<boolean> {
    const n = await this.#db.runCounted(
      `update rt_run set halted = 1 where status = 'running' and (request_id = ?
         or parent_run = (select run_id from rt_run where request_id = ? and status = 'running'))`,
      requestId,
      requestId,
    );
    return n > 0;
  }

  /** この回が頼んだ、まだ締まっていない回 */
  children(runId: string): Promise<RunRow[]> {
    return this.#db.all<RunRow>("select * from rt_run where parent_run = ? and status = 'running'", runId);
  }

  async isRunning(runId: string): Promise<boolean> {
    return (await this.#db.get("select 1 as hit from rt_run where run_id = ? and status = 'running'", runId)) !== undefined;
  }

  approval(run: { runId: string; attempt: number }, callId: string): Promise<ApprovalRow | undefined> {
    return this.#db.get<ApprovalRow>(
      "select * from rt_approval where run_id = ? and attempt = ? and call_id = ?",
      run.runId,
      run.attempt,
      callId,
    );
  }

  async askApproval(
    run: { runId: string; attempt: number; requestId: string; conversationId: string },
    a: { callId: string; taskId: number; name: string; input: unknown; reason: string; now: number; expires: number },
  ): Promise<void> {
    const input = JSON.stringify(a.input ?? null);
    if (byteLength(input) + byteLength(a.reason) > MAX_STORED_BYTES) throw new Error("承認を待つには入力が大きすぎます");
    await this.#db.run(
      `insert into rt_approval (run_id, attempt, call_id, request_id, conv_key, month, task_id, name, input_json, reason, asked_at, expires_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.runId,
      run.attempt,
      a.callId,
      run.requestId,
      run.conversationId,
      jstMonth(a.now),
      a.taskId,
      a.name,
      input,
      a.reason,
      a.now,
      a.expires,
    );
  }

  /** 決める。もう決まっている・期限を過ぎた・回が締まったものなら undefined */
  decide(
    requestId: string,
    callId: string,
    a: { approve: boolean; note: string | null; now: number },
  ): Promise<ApprovalRow | undefined> {
    return this.#db.get<ApprovalRow>(
      `update rt_approval set decision = ?, note = ?, decided_at = ?
       where request_id = ? and call_id = ? and decision is null and expires_at > ?
         and run_id in (select run_id from rt_run where request_id = ? and status = 'running' and halted = 0 and attempt = rt_approval.attempt)
       returning *`,
      a.approve ? 1 : 0,
      a.note,
      a.now,
      requestId,
      callId,
      a.now,
      requestId,
    );
  }

  async approvals(now: number, requestId?: string): Promise<Approval[]> {
    const rows = await this.#db.all<ApprovalRow>(
      `select a.* from rt_approval a join rt_run r on r.run_id = a.run_id and r.attempt = a.attempt
       where r.status = 'running' and r.halted = 0 and a.decision is null and a.expires_at > ? and a.request_id = coalesce(?, a.request_id)
       order by a.asked_at, a.rowid`,
      now,
      requestId ?? null,
    );
    return rows.map(approvalOf);
  }

  /** この会話の回が承認を待った区間。列の後ろで待っていた回の時間からも引く */
  waitsOf(convKey: string): Promise<Wait[]> {
    return this.#db.all<Wait>(
      'select asked_at as "from", decided_at as "to", expires_at as expires from rt_approval where conv_key = ?',
      convKey,
    );
  }

  /** 会話を消す印を付け、走っている回は止める印も付ける。落ちても、開き直してから消し終える。まだ走っている回の番号を返す */
  forget(convKey: string): Promise<string[]> {
    return this.#db.transaction(async (tx) => {
      await tx.run(
        `update rt_run set forget = 1, halted = case when status = 'running' then 1 else halted end where conv_key = ?
           or parent_run in (select run_id from rt_run where conv_key = ?)`,
        convKey,
        convKey,
      );
      await tx.run("delete from rt_conversation where id = ?", convKey);
      await tx.run("delete from turn where conv_key = ?", convKey);
      const rows = await tx.all<{ request_id: string }>(
        "select request_id from rt_run where conv_key = ? and status = 'running'",
        convKey,
      );
      return rows.map((r) => r.request_id);
    });
  }

  /** 消す印の付いた、締まった回 */
  forgotten(): Promise<RunRow[]> {
    return this.#db.all<RunRow>(`select * from rt_run where ${LEFTOVER}`);
  }

  /** 印の付いた回の本文を、pi の会話ごと消す。通知の届いていない回は、通知に要る分だけを残す */
  purge(rows: RunRow[]): Promise<void> {
    return this.#db.transaction(async (tx) => {
      await purgeConversations(tx, rows);
      for (const row of rows) {
        await tx.run("delete from rt_call where run_id in (?, ?)", row.run_id, firstCalls(row.run_id));
        await tx.run("delete from rt_approval where run_id = ?", row.run_id);
        await tx.run("delete from turn where request_id = ?", row.request_id);
        await tx.run(
          "delete from rt_conversation where pi_id = ? and prefix = ?",
          row.pi_conv,
          prefixOfMonth(row.month),
        );
        await tx.run("delete from rt_run where run_id = ? and notify_due is null", row.run_id);
        const kept = await tx.get<{ result_json: string | null }>(
          "select result_json from rt_run where run_id = ?",
          row.run_id,
        );
        if (!kept?.result_json) continue;
        const bare = { ...JSON.parse(kept.result_json), answer: null, calls: [], failures: [], extra: null };
        await tx.run(
          `update rt_run set result_json = ?, notes_json = null, gate_json = null, gate_state = null, first_json = null, forget = 2
           where run_id = ?`,
          JSON.stringify(bare),
          row.run_id,
        );
      }
    });
  }

  submitted(run: { requestId: string; runId: string }, submissionId: number): Promise<void> {
    return this.#db.transaction(async (tx) => {
      await tx.run(
        "update rt_run set submission_id = ?, first_json = null where request_id = ?",
        submissionId,
        run.requestId,
      );
      await tx.run("delete from rt_call where run_id = ?", firstCalls(run.runId));
    });
  }

  /** この pi の会話に、ほかの回が何か残しているか */
  async sharesConversation(row: RunRow): Promise<boolean> {
    const other = await this.#db.get(
      "select 1 as hit from rt_run where pi_conv = ? and month = ? and submission_id is not null and request_id <> ? limit 1",
      row.pi_conv,
      row.month,
      row.request_id,
    );
    return other !== undefined;
  }

  progress(requestId: string, a: { responses: number; notes: object }): Promise<void> {
    return this.#db.run(
      "update rt_run set responses = ?, notes_json = ? where request_id = ? and status = 'running'",
      a.responses,
      JSON.stringify(a.notes),
      requestId,
    );
  }

  /** 終わった道具の控え。走り直した道具は callId で置き換える */
  /** unhooked は、afterTool をまだ通していない結果 */
  recordCall(
    run: { requestId: string; runId: string },
    callId: string,
    call: TraceCall,
    notes: object,
    unhooked = false,
  ) {
    return this.#db.transaction(async (tx) => {
      const n = await tx.runCounted(
        "update rt_run set notes_json = ? where request_id = ? and status = 'running'",
        JSON.stringify(notes),
        run.requestId,
      );
      if (n === 0) return;
      await tx.run(
        `insert into rt_call (run_id, call_id, seq, name, input_json, result, unhooked)
         values (?, ?, (select coalesce(max(seq), 0) + 1 from rt_call where run_id = ?), ?, ?, ?, ?)
         on conflict (run_id, call_id) do update set result = excluded.result, failed = 0, unhooked = excluded.unhooked`,
        run.runId,
        callId,
        run.runId,
        call.name,
        JSON.stringify(call.input ?? null),
        byteLength(call.result) > MAX_STORED_BYTES ? TOO_LONG : call.result,
        unhooked ? 1 : 0,
      );
    });
  }

  recordFailure(run: { requestId: string; runId: string }, callId: string, a: ToolFailure): Promise<void> {
    return this.#db.run(
      `insert into rt_call (run_id, call_id, seq, name, input_json, result, failed)
       select run_id, ?, (select coalesce(max(seq), 0) + 1 from rt_call where run_id = ?), ?, 'null', ?, 1
       from rt_run where request_id = ? and status = 'running'
       on conflict (run_id, call_id) do update set result = excluded.result, failed = 1`,
      callId,
      run.runId,
      a.name,
      a.reason,
      run.requestId,
    );
  }

  async callsOf(runId: string): Promise<(TraceCall & { callId: string; failed: boolean; unhooked: boolean })[]> {
    const rows = await this.#db.all<{
      call_id: string;
      name: string;
      input_json: string;
      result: string;
      failed: number;
      unhooked: number;
    }>("select call_id, name, input_json, result, failed, unhooked from rt_call where run_id = ? order by seq", runId);
    return rows.map((r) => ({
      callId: r.call_id,
      name: r.name,
      input: inputOf(r.input_json),
      result: r.result,
      failed: r.failed === 1,
      unhooked: r.unhooked === 1,
    }));
  }

  /** 締める。先に締めてあれば何もせず false */
  finish(
    requestId: string,
    a: {
      status: "done" | "error";
      result: object;
      now: number;
      /** turn に残す答え。残さないなら null */
      answer: { text: string; flags: string[] } | null;
      /** 確定の通知を送り直す時刻。通知しないなら null */
      notifyDue: number | null;
    },
  ): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      const row = await tx.get<RunRow>(
        "select * from rt_run where request_id = ? and status = 'running'",
        requestId,
      );
      if (!row) return false;
      // 頼まれた回の分は、頼んだ側の通知に入る
      const notifyDue = row.parent_run === null ? a.notifyDue : null;
      await tx.run(
        "update rt_run set status = ?, finished_at = ?, result_json = ?, notify_due = ? where request_id = ?",
        a.status,
        a.now,
        JSON.stringify(a.result),
        notifyDue,
        requestId,
      );
      // 決めないまま締まった待ちを閉じないと、期限まで待ち続けたことになる
      await tx.run(
        "update rt_approval set decided_at = ? where run_id = ? and decided_at is null",
        a.now,
        row.run_id,
      );
      if (a.answer && row.once === 0 && row.forget === 0) {
        await addTurn(tx, {
          convKey: row.conv_key,
          month: row.month,
          now: a.now,
          role: "assistant",
          text: a.answer.text,
          flags: a.answer.flags,
          requestId,
        });
      }
      if (notifyDue === null) await clearRun(tx, { ...row, finished_at: a.now });
      return true;
    });
  }

  /** 締めて、まだ通知の届いていない回 */
  unsettled(now: number): Promise<RunRow[]> {
    return this.#db.all<RunRow>(
      "select * from rt_run where notify_due is not null and notify_due <= ? order by finished_at",
      now,
    );
  }

  /** 通知が届いた。回の材料はもう要らない */
  settled(row: RunRow): Promise<void> {
    return this.#db.transaction((tx) => clearRun(tx, row));
  }

  /** 締めてからの長さだけ間をあける（1分から1時間） */
  postpone(row: RunRow, now: number): Promise<void> {
    const wait = Math.min(Math.max(now - (row.finished_at ?? now), NOTIFY_MIN_MS), NOTIFY_MAX_MS);
    return this.#db.run(
      "update rt_run set notify_due = ? where run_id = ? and finished_at = ? and notify_due is not null",
      now + wait,
      row.run_id,
      row.finished_at,
    );
  }

  /** 二度目の返答に要る時間を過ぎた結果を消す */
  dropResults(now: number): Promise<void> {
    return this.#db.run(
      "update rt_run set result_json = null where result_json is not null and notify_due is null and finished_at <= ?",
      now - RESULT_KEEP_MS,
    );
  }

  /** 次に片づけの要る時刻 */
  async nextDue(keepResults: boolean): Promise<number | null> {
    const notify = await this.#db.get<{ at: number | null }>(
      "select min(notify_due) as at from rt_run",
    );
    const result = keepResults
      ? undefined
      : await this.#db.get<{ at: number | null }>(
          "select min(finished_at) as at from rt_run where result_json is not null and notify_due is null",
        );
    // 消し残しがある
    const forgotten = await this.#db.get<{ at: number | null }>(
      `select min(finished_at) as at from rt_run where ${LEFTOVER}`,
    );
    const times = [notify?.at ?? null, forgotten?.at ?? null, result?.at == null ? null : result.at + RESULT_KEEP_MS];
    const live = times.filter((t): t is number => t !== null);
    return live.length === 0 ? null : Math.min(...live);
  }

  /** 送る前に、かかりうる額を仮に足しておく。応答を見ずに落ちた分がこれで残る */
  async reserve(
    owner: UsageOwner,
    a: { model: string; costUsd: number; now: number },
  ): Promise<number> {
    const row = await this.#db.get<{ id: number }>(
      `insert into usage_event (at, month, run_id, kind, attempt, model, input, output, cache_read, cache_write, cost_usd, reserved, sub_run)
       values (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, 1, ?) returning id`,
      a.now,
      jstMonth(a.now),
      owner.runId,
      owner.kind,
      owner.attempt,
      a.model,
      a.costUsd,
      owner.subRun ?? null,
    );
    if (!row) throw new Error("使用量の見込みを書けませんでした");
    return row.id;
  }

  rereserve(id: number, costUsd: number): Promise<void> {
    return this.#db.run(
      "update usage_event set cost_usd = ? where id = ? and reserved = 1",
      costUsd,
      id,
    );
  }

  async record(
    owner: UsageOwner,
    a: UsageNumbers & {
      now: number;
      source: UsageRow["source"];
      reservation?: number | undefined;
    },
  ): Promise<void> {
    const numbers = [a.model, a.input, a.output, a.cacheRead, a.cacheWrite, a.costUsd] as const;
    if (a.reservation !== undefined) {
      await this.#db.run(
        `update usage_event set model = ?, input = ?, output = ?, cache_read = ?, cache_write = ?, cost_usd = ?, reserved = 0
         where id = ?`,
        ...numbers,
        a.reservation,
      );
      return;
    }
    await this.#db.run(
      `insert into usage_event (at, month, run_id, kind, attempt, source, sub_run, model, input, output, cache_read, cache_write, cost_usd)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.now,
      jstMonth(a.now),
      owner.runId,
      owner.kind,
      owner.attempt,
      a.source,
      owner.subRun ?? null,
      ...numbers,
    );
  }

  /** 見込みの行も含めた、今月の合計（ドル） */
  async monthUsd(now: number): Promise<number> {
    const row = await this.#db.get<{ usd: number | null }>(
      "select sum(cost_usd) as usd from usage_event where month = ?",
      jstMonth(now),
    );
    return row?.usd ?? 0;
  }

  /** 新しい方から limit 件を、古い順で返す */
  async turns(convKey: string, a: { limit?: number; before?: number } = {}): Promise<Turn[]> {
    const rows = await this.#db.all<Omit<Turn, "flags" | "requestId"> & { flags: string | null; request_id: string | null }>(
      "select seq, role, text, at, flags, request_id from turn where conv_key = ? and seq < ? order by seq desc limit ?",
      convKey,
      a.before ?? Number.MAX_SAFE_INTEGER,
      pageOf(a.limit),
    );
    return rows.reverse().map(({ request_id, flags, ...r }) => ({
      ...r,
      flags: flags === null ? [] : (JSON.parse(flags) as string[]),
      requestId: request_id,
    }));
  }

  /** 新しい順。finishedSince があれば、始めた順でなく締めた順 */
  async runs<S extends Shape>(a: RunFilter = {}): Promise<RunView<S>[]> {
    const rows = await this.#db.all<RunRow>(
      `select * from rt_run
       where forget = 0 and conv_key = coalesce(?, conv_key) and kind = coalesce(?, kind) and started_at >= ?
         ${a.finishedSince === undefined ? "" : "and finished_at >= ?"}
       order by ${a.finishedSince === undefined ? "started_at" : "finished_at"} desc, rowid desc limit ?`,
      a.conversationId ?? null,
      a.kind ?? null,
      a.since ?? 0,
      ...(a.finishedSince === undefined ? [] : [a.finishedSince]),
      pageOf(a.limit),
    );
    return rows.map((r) => {
      const result = r.result_json === null ? null : (inputOf(r.result_json) as AskResult<S> | null);
      return {
        requestId: r.request_id,
        runId: r.run_id,
        conversationId: r.conv_key,
        kind: r.kind,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        ...(r.parent_run === null ? {} : { parentRunId: r.parent_run }),
        ...(r.status === "running"
          ? { state: "running" as const }
          : result === null
            ? { state: "expired" as const }
            : { state: "done" as const, result }),
      };
    });
  }

  /** month は日本時間の YYYYMM */
  async usage(month: string): Promise<UsageReport> {
    const sums = await this.#db.get<Omit<UsageReport, "month" | "byKind" | "byModel" | "byDay">>(
      `select coalesce(sum(input), 0) as inputTokens, coalesce(sum(output), 0) as outputTokens,
              coalesce(sum(cache_read), 0) as cacheReadTokens, coalesce(sum(cache_write), 0) as cacheWriteTokens,
              coalesce(sum(cost_usd), 0) as usd,
              coalesce(sum(case when reserved = 1 then cost_usd end), 0) as reservedUsd,
              count(distinct run_id) as runs,
              count(distinct case when attempt > 1 then run_id end) as retried
       from usage_event where month = ?`,
      month,
    );
    if (!sums) throw new Error("使用量を読めませんでした");
    const by = async (column: string): Promise<Record<string, number>> => {
      const rows = await this.#db.all<{ k: string; usd: number }>(
        `select ${column} as k, sum(cost_usd) as usd from usage_event where month = ? group by 1 order by 1`,
        month,
      );
      return Object.fromEntries(rows.map((r) => [r.k, r.usd]));
    };
    const day = `date((at + ${JST_OFFSET_MS}) / 1000, 'unixepoch')`;
    return { month, ...sums, byKind: await by("kind"), byModel: await by("model"), byDay: await by(day) };
  }

  async usageOf(runId: string): Promise<UsageRow[]> {
    const rows = await this.#db.all<{
      model: string;
      input: number;
      output: number;
      cache_read: number;
      cache_write: number;
      cost_usd: number;
      reserved: number;
      source: UsageRow["source"];
      sub_run: string | null;
    }>("select * from usage_event where run_id = ? or sub_run = ? order by id", runId, runId);
    return rows.map((r) => ({
      model: r.model,
      input: r.input,
      output: r.output,
      cacheRead: r.cache_read,
      cacheWrite: r.cache_write,
      costUsd: r.cost_usd,
      reserved: r.reserved === 1,
      // 頼んだ回から見れば、道具の中で使った分
      source: r.sub_run === null || r.sub_run === runId ? r.source : "tool",
    }));
  }

  /** 会話と同じ期限で、やり取りと締めた回を消す。使用量は残す */
  async dropExpired(now: number): Promise<void> {
    const rows = await this.#db.all<{ month: string }>(
      "select month from turn union select month from rt_approval union select month from rt_run where status <> 'running' and notify_due is null",
    );
    for (const m of expiredMonths(rows.map((r) => r.month), now)) {
      await this.#db.run("delete from turn where month = ?", m);
      await this.#db.run(
        "delete from rt_approval where month = ? and run_id not in (select run_id from rt_run where status = 'running')",
        m,
      );
      await this.#db.run(
        "delete from rt_run where month = ? and status <> 'running' and notify_due is null",
        m,
      );
    }
  }
}

/** 番号ではなく回で引く。通知を待つ間に、同じ番号で聞き直した回が走っていることがある */
async function clearRun(tx: SqlExec, row: RunRow): Promise<void> {
  const n = await tx.runCounted(
    "update rt_run set notify_due = null, context_json = null, notes_json = null, gate_json = null, gate_state = null, first_json = null where run_id = ? and finished_at = ?",
    row.run_id,
    row.finished_at,
  );
  if (n === 0) return;
  // 待った区間だけは、列の後ろの回の時間から引くのに残す
  await tx.run("update rt_approval set input_json = 'null', reason = '', note = null where run_id = ?", row.run_id);
  await tx.run("delete from rt_call where run_id in (?, ?)", row.run_id, firstCalls(row.run_id));
}
