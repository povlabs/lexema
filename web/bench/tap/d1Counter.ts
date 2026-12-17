// D1 as `fromD1` reaches it, over a local SQLite dictionary, counting round
// trips: each `batch()` or lone `.all()` is one trip to D1, as in the Worker.
// The bench's local mode reads the tap's rounds and statements with it.

import { DatabaseSync } from "node:sqlite";
import { fromD1, type D1Like, type D1StatementLike, type LookupDatabase, type SqlValue } from "@lexema/lookup/database.ts";

export interface D1Counts {
  rounds: number;
  statements: number;
}

export function countingD1(sqlite: DatabaseSync): { db: LookupDatabase; counts: D1Counts } {
  const counts: D1Counts = { rounds: 0, statements: 0 };
  const run = (sql: string, params: readonly SqlValue[]) => {
    counts.statements++;
    return { results: sqlite.prepare(sql).all(...(params as never[])) };
  };
  const statement = (sql: string, params: readonly SqlValue[] = []): D1StatementLike & { sql: string; params: readonly SqlValue[] } => ({
    sql,
    params,
    bind: (...bound: SqlValue[]) => statement(sql, bound),
    all: async <T,>() => {
      counts.rounds++;
      return run(sql, params) as { results: T[] };
    },
  });
  const d1: D1Like = {
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      counts.rounds++;
      return statements.map((each) => {
        const { sql, params } = each as unknown as { sql: string; params: readonly SqlValue[] };
        return run(sql, params);
      });
    },
  };
  return { db: fromD1(d1), counts };
}
