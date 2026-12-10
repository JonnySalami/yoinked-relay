import * as sqlite from "node:sqlite";
import { describe, expect, it } from "vitest";

describe("node:sqlite smoke test", () => {
  it("opens an in-memory database and executes SELECT 1 AS ok", () => {
    const SqliteDatabase = sqlite.Database ?? sqlite.DatabaseSync;
    const db = new SqliteDatabase(":memory:");

    try {
      const row = db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
      expect(row).toEqual({ ok: 1 });
    } finally {
      db.close();
    }
  });
});
