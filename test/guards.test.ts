import { describe, expect, it } from "vitest";

import { validateRedisCommand } from "../src/adapters/redisGuards.js";
import { validateReadOnlySql } from "../src/adapters/sqlGuards.js";

describe("validateReadOnlySql", () => {
  it("allows read-only select queries", () => {
    expect(() => validateReadOnlySql("SELECT * FROM users")).not.toThrow();
  });

  it.each(["select ';' as s", "/* note */ select 1", "-- note\nselect 1", "(select 1)", "VALUES (1)", "  with t as (select 1) select * from t"])(
    "allows %s",
    (sql) => {
      expect(() => validateReadOnlySql(sql)).not.toThrow();
    },
  );

  it.each(["selection", "/* select */ delete from t", "-- select\ndrop table t", "(delete from t)", ""])(
    "blocks %s",
    (sql) => {
      expect(() => validateReadOnlySql(sql)).toThrow("Only read-only SQL statements");
    },
  );

  it("blocks write statements", () => {
    expect(() => validateReadOnlySql("DELETE FROM users")).toThrow("Only read-only SQL statements");
  });
});

describe("validateRedisCommand", () => {
  it("allows allowlisted commands", () => {
    expect(validateRedisCommand("GET sample:key")).toEqual(["GET", "sample:key"]);
  });

  it("blocks write commands", () => {
    expect(() => validateRedisCommand("SET sample:key value")).toThrow("allowlist");
  });
});
