import { beforeEach, describe, expect, it, vi } from "vitest";

const poolQueryMock = vi.fn();
const clientQueryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn();
const endMock = vi.fn();
const onMock = vi.fn<(event: string, handler: (err: Error) => void) => void>();
const poolOptions = vi.hoisted(() => [] as Array<{ connectionString: string; ssl: unknown }>);

vi.mock("pg", () => ({
  Pool: class {
    query = poolQueryMock;
    connect = connectMock;
    end = endMock;
    on = onMock;
    constructor(options: { connectionString: string; ssl: unknown }) {
      poolOptions.push(options);
    }
  },
}));

import { createPostgresAdapter } from "../src/adapters/postgresAdapter.js";
import type { PostgresAdapterConfig } from "../src/types.js";

const adapterConfig: PostgresAdapterConfig = {
  type: "postgres",
  enabled: true,
  path: "postgres",
  host: "localhost",
  port: 5432,
  database: "app",
  userEnv: "POSTGRES_USER",
  passwordEnv: "POSTGRES_PASSWORD",
};
const limits = { timeoutMs: 30000, maxRows: 3 };

type Statement = string | { text: string; queryMode?: string };

function isUserStatement(statement: Statement): statement is { text: string; queryMode?: string } {
  return typeof statement !== "string";
}

function answerUserStatementWith(answer: () => Promise<unknown>) {
  clientQueryMock.mockImplementation((statement: Statement) =>
    isUserStatement(statement) ? answer() : Promise.resolve({ rows: [], rowCount: null }),
  );
}

function captureTool() {
  const adapter = createPostgresAdapter("postgres", adapterConfig, limits);
  const recordToolCall = vi.fn();
  const handlers = new Map<string, (args: { sql: string }) => Promise<unknown>>();
  adapter.registerTools(
    {
      tool(name: string, _description: string, _schema: unknown, handler: (args: { sql: string }) => Promise<unknown>) {
        handlers.set(name, handler);
      },
    } as never,
    {
      adapterName: "postgres",
      logger: { info: vi.fn(), error: vi.fn() } as never,
      queryLogLevel: "redacted",
      recordToolCall,
    },
  );
  return { adapter, handler: handlers.get("query")!, recordToolCall };
}

describe("createPostgresAdapter", () => {
  beforeEach(() => {
    process.env.POSTGRES_USER = "user";
    process.env.POSTGRES_PASSWORD = "pass";
    poolQueryMock.mockReset();
    clientQueryMock.mockReset();
    releaseMock.mockReset();
    connectMock.mockReset();
    endMock.mockReset();
    onMock.mockReset();
    connectMock.mockResolvedValue({ query: clientQueryMock, release: releaseMock });
  });

  it("blocks write queries", async () => {
    const { handler } = captureTool();
    const result = await handler({ sql: "DELETE FROM users" });
    expect(result).toMatchObject({ isError: true });
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("runs the statement in a read-only transaction that is always rolled back", async () => {
    answerUserStatementWith(() => Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 }));
    const { handler } = captureTool();
    const result = await handler({ sql: "SELECT 1" });

    expect(result).toMatchObject({
      content: [{ type: "text", text: JSON.stringify([{ id: 1 }], null, 2) }],
    });
    expect(clientQueryMock.mock.calls.map((call) => call[0] as Statement)).toEqual([
      "BEGIN TRANSACTION READ ONLY",
      "SET LOCAL statement_timeout = 30000",
      { text: "SELECT 1", queryMode: "extended" },
      "ROLLBACK",
    ]);
    expect(releaseMock).toHaveBeenCalledWith(undefined);
  });

  it("rolls back and releases the connection when the statement fails", async () => {
    answerUserStatementWith(() => Promise.reject(new Error("cannot execute DELETE in a read-only transaction")));
    const { handler } = captureTool();
    const result = await handler({ sql: "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d" });

    expect(result).toMatchObject({
      isError: true,
      content: [{ text: "Query failed: cannot execute DELETE in a read-only transaction" }],
    });
    expect(clientQueryMock).toHaveBeenLastCalledWith("ROLLBACK");
    expect(releaseMock).toHaveBeenCalledWith(undefined);
  });

  it("destroys the connection when the rollback fails", async () => {
    clientQueryMock.mockImplementation((statement: Statement) =>
      statement === "ROLLBACK"
        ? Promise.reject(new Error("connection lost"))
        : Promise.resolve({ rows: [], rowCount: 0 }),
    );
    const { handler } = captureTool();
    await handler({ sql: "SELECT 1" });
    expect(releaseMock).toHaveBeenCalledWith(expect.objectContaining({ message: "connection lost" }));
  });

  it("truncates results beyond the row limit and says so", async () => {
    answerUserStatementWith(() =>
      Promise.resolve({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }], rowCount: 4 }),
    );
    const { handler, recordToolCall } = captureTool();
    const result = (await handler({ sql: "SELECT id FROM t" })) as { content: Array<{ text: string }> };

    expect(JSON.parse(result.content[0]!.text)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(result.content[1]?.text).toBe("Result truncated to the first 3 rows.");
    expect(recordToolCall).toHaveBeenCalledWith(expect.objectContaining({ resultCount: 4 }));
  });

  it("returns an error when no connection is available", async () => {
    connectMock.mockRejectedValue(new Error("timeout exceeded when trying to connect"));
    const { handler } = captureTool();
    await expect(handler({ sql: "SELECT 1" })).resolves.toMatchObject({ isError: true });
  });

  it("reports health and closes pool", async () => {
    poolQueryMock.mockResolvedValueOnce({ rows: [{ database: "app", user_name: "user" }] });
    const { adapter } = captureTool();
    await expect(adapter.healthCheck()).resolves.toMatchObject({ ok: true });
    await adapter.close();
    expect(endMock).toHaveBeenCalledTimes(1);
  });

  it("reports unhealthy status on health failure", async () => {
    poolQueryMock.mockRejectedValue(new Error("unavailable"));
    const { adapter } = captureTool();
    await expect(adapter.healthCheck()).resolves.toMatchObject({ ok: false });
  });

  it("registers a pool error listener that suppresses uncaught throws", () => {
    captureTool();
    expect(onMock).toHaveBeenCalledWith("error", expect.any(Function));
    const errorCall = onMock.mock.calls.find((call) => call[0] === "error");
    expect(errorCall).toBeDefined();
    const handler = errorCall![1];
    const writeSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(() => handler(new Error("idle drop"))).not.toThrow();
    expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining("[postgres:postgres] idle drop"));
    writeSpy.mockRestore();
  });

  it("stringifies non-Error rejections", async () => {
    connectMock.mockRejectedValue("connection reset");
    poolQueryMock.mockRejectedValue("connection reset");
    const { adapter, handler } = captureTool();
    await expect(handler({ sql: "SELECT 1" })).resolves.toMatchObject({
      content: [{ type: "text", text: "Query failed: connection reset" }],
    });
    await expect(adapter.healthCheck()).resolves.toMatchObject({ error: "connection reset" });
  });

  it("falls back to the row count when pg reports no rowCount", async () => {
    answerUserStatementWith(() => Promise.resolve({ rows: [{ id: 1 }, { id: 2 }], rowCount: null }));
    const { handler, recordToolCall } = captureTool();
    await handler({ sql: "SELECT id FROM t" });
    expect(recordToolCall).toHaveBeenCalledWith(expect.objectContaining({ resultCount: 2 }));
  });

  it("enables ssl and tolerates missing credential env vars", () => {
    delete process.env.POSTGRES_USER;
    delete process.env.POSTGRES_PASSWORD;
    createPostgresAdapter("postgres", { ...adapterConfig, host: "db.internal", ssl: true }, limits);
    expect(poolOptions.at(-1)).toMatchObject({
      connectionString: "postgresql://db.internal:5432/app",
      ssl: { rejectUnauthorized: false },
    });
  });
});
