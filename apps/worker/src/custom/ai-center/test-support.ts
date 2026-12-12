/**
 * AI 中心测试专用 D1/SQLite 夹具包装器。
 *
 * 复用上游 `openDerivedStateDatabase()` 的表结构与初始数据，同时补齐真实 Cloudflare D1 的
 * `DB.batch()` 行为：在同一 `BEGIN IMMEDIATE ... COMMIT` 事务内执行整批语句，且对 `SELECT` /
 * `PRAGMA` / `RETURNING` 语句返回结果集 `results`（并继续强制执行 D1 100 绑定参数上限）。
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { openDerivedStateDatabase } from "../../subscription-d1-test-support";
import type { Env } from "../../types";

function d1Meta(changes = 0): D1Meta & Record<string, unknown> {
  return {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: changes,
    last_row_id: 0,
    changed_db: changes > 0,
    changes,
  };
}

class BatchSelectD1PreparedStatement {
  private values: SQLInputValue[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}

  bind(...values: unknown[]): this {
    if (values.length > 100) throw new Error("D1 bound parameter limit exceeded");
    this.values = values as SQLInputValue[];
    return this;
  }

  async all<T>(): Promise<D1Result<T>> {
    return {
      results: this.db.prepare(this.sql).all(...this.values) as T[],
      success: true,
      meta: d1Meta(),
    };
  }

  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }

  async run(): Promise<D1Result> {
    return this.executeSync();
  }

  executeSync(): D1Result {
    const stmt = this.db.prepare(this.sql);
    if (stmt.columns().length > 0) {
      const results = stmt.all(...this.values);
      return { success: true, results, meta: d1Meta(0) };
    }
    const result = stmt.run(...this.values);
    return { success: true, results: [], meta: d1Meta(Number(result.changes)) };
  }
}

export class BatchSelectD1Database {
  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string): BatchSelectD1PreparedStatement {
    return new BatchSelectD1PreparedStatement(this.db, sql);
  }

  async batch(statements: BatchSelectD1PreparedStatement[]): Promise<D1Result[]> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => statement.executeSync());
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function openAiCenterTestDatabase(): { db: DatabaseSync; env: Env } {
  const fixture = openDerivedStateDatabase();
  const database = new BatchSelectD1Database(fixture.db);
  return {
    db: fixture.db,
    env: {
      ...fixture.env,
      DB: database as unknown as D1Database,
    },
  };
}
