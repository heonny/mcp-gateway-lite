import { beforeEach, describe, expect, it, vi } from "vitest";

const connectMock = vi.fn();
const sendCommandMock = vi.fn();
const pingMock = vi.fn();
const dbSizeMock = vi.fn();
const quitMock = vi.fn();
const withCommandOptionsMock = vi.fn(() => ({ ping: pingMock, dbSize: dbSizeMock }));
const onMock = vi.fn<(event: string, handler: (err: Error) => void) => void>();

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("redis", () => ({
  createClient: createClientMock.mockImplementation(() => ({
    connect: connectMock,
    sendCommand: sendCommandMock,
    ping: pingMock,
    dbSize: dbSizeMock,
    quit: quitMock,
    withCommandOptions: withCommandOptionsMock,
    on: onMock,
    isOpen: true,
  })),
}));

import { createRedisAdapter } from "../src/adapters/redisAdapter.js";

const limits = { timeoutMs: 30000, maxRows: 10000 };

function captureTool(passwordEnv: string | null = "REDIS_PASSWORD") {
  const adapter = createRedisAdapter("redis", {
    type: "redis",
    enabled: true,
    path: "redis",
    host: "localhost",
    port: 6379,
    db: 0,
    ...(passwordEnv ? { passwordEnv } : {}),
  }, limits);
  const recordToolCall = vi.fn();
  const handlers = new Map<string, (args: { command: string }) => Promise<unknown>>();
  adapter.registerTools(
    {
      tool(
        name: string,
        _description: string,
        _schema: unknown,
        handler: (args: { command: string }) => Promise<unknown>,
      ) {
        handlers.set(name, handler);
      },
    } as never,
    {
      adapterName: "redis",
      logger: { info: vi.fn(), error: vi.fn() } as never,
      queryLogLevel: "redacted",
      recordToolCall,
    },
  );
  return { adapter, handler: handlers.get("command")!, recordToolCall };
}

describe("createRedisAdapter", () => {
  beforeEach(() => {
    process.env.REDIS_PASSWORD = "pass";
    connectMock.mockReset();
    sendCommandMock.mockReset();
    pingMock.mockReset();
    dbSizeMock.mockReset();
    quitMock.mockReset();
    onMock.mockReset();
    connectMock.mockResolvedValue(undefined);
  });

  it("rejects commands instead of queueing them while disconnected", () => {
    captureTool();
    expect(createClientMock).toHaveBeenLastCalledWith(expect.objectContaining({ disableOfflineQueue: true }));
  });

  it("times out health commands that were already sent", () => {
    captureTool();
    expect(withCommandOptionsMock).toHaveBeenLastCalledWith({ timeout: 5000, rejectInFlight: true });
  });

  it("answers the health check when the first connect never settles", async () => {
    vi.useFakeTimers();
    try {
      connectMock.mockReturnValue(new Promise(() => {}));
      pingMock.mockRejectedValue(new Error("The client is closed"));
      dbSizeMock.mockRejectedValue(new Error("The client is closed"));
      const { adapter } = captureTool();

      const health = adapter.healthCheck();
      await vi.advanceTimersByTimeAsync(5000);
      await expect(health).resolves.toMatchObject({ ok: false, error: "The client is closed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("pins RESP2 so raw replies keep their flat-array shape", () => {
    captureTool();
    expect(createClientMock).toHaveBeenLastCalledWith(expect.objectContaining({ RESP: 2 }));
  });

  it("blocks write commands", async () => {
    const { handler } = captureTool();
    const result = await handler({ command: "SET mykey value" });
    expect(result).toMatchObject({ isError: true });
  });

  it("executes allowlisted commands", async () => {
    sendCommandMock.mockResolvedValue("value");
    const { handler } = captureTool();
    const result = await handler({ command: "GET mykey" });
    expect(result).toMatchObject({
      content: [{ type: "text", text: JSON.stringify("value", null, 2) }],
    });
  });

  it("passes the query timeout to the command", async () => {
    sendCommandMock.mockResolvedValue("value");
    const { handler } = captureTool();
    await handler({ command: "GET mykey" });
    expect(sendCommandMock).toHaveBeenCalledWith(["GET", "mykey"], { timeout: 30000, rejectInFlight: true });
  });

  it("truncates array replies beyond the row limit and says so", async () => {
    sendCommandMock.mockResolvedValue(Array.from({ length: 10001 }, (_, n) => `k${n}`));
    const { handler, recordToolCall } = captureTool();
    const result = (await handler({ command: "KEYS *" })) as { content: Array<{ text: string }> };
    expect(JSON.parse(result.content[0]!.text)).toHaveLength(10000);
    expect(result.content[1]?.text).toBe("Result truncated to the first 10000 elements.");
    expect(recordToolCall).toHaveBeenCalledWith(expect.objectContaining({ resultCount: 10001 }));
  });

  it("reports health and closes client", async () => {
    pingMock.mockResolvedValue("PONG");
    dbSizeMock.mockResolvedValue(12);
    const { adapter } = captureTool();
    await expect(adapter.healthCheck()).resolves.toMatchObject({ ok: true });
    await adapter.close();
    expect(quitMock).toHaveBeenCalledTimes(1);
  });

  it("returns command errors and unhealthy health checks", async () => {
    sendCommandMock.mockRejectedValueOnce(new Error("boom"));
    pingMock.mockRejectedValueOnce(new Error("boom"));
    const { adapter, handler } = captureTool();
    await expect(handler({ command: "GET mykey" })).resolves.toMatchObject({ isError: true });
    await expect(adapter.healthCheck()).resolves.toMatchObject({ ok: false });
  });

  it("registers an error listener and survives failed initial connect", async () => {
    connectMock.mockRejectedValueOnce(new Error("EHOSTUNREACH"));
    pingMock.mockRejectedValueOnce(new Error("EHOSTUNREACH"));
    const writeSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    const { adapter } = captureTool();
    expect(onMock).toHaveBeenCalledWith("error", expect.any(Function));

    await expect(adapter.healthCheck()).resolves.toMatchObject({ ok: false });
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringContaining("[redis:redis] initial connect failed"),
    );

    writeSpy.mockRestore();
  });

  it("emitted error events are captured without throwing", () => {
    captureTool();
    const errorCall = onMock.mock.calls.find((call) => call[0] === "error");
    expect(errorCall).toBeDefined();
    const handler = errorCall![1];
    const writeSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(() => handler(new Error("boom"))).not.toThrow();
    expect(writeSpy).toHaveBeenCalledWith(expect.stringContaining("[redis:redis] boom"));
    writeSpy.mockRestore();
  });

  it("stringifies non-Error rejections", async () => {
    sendCommandMock.mockRejectedValueOnce("socket closed");
    pingMock.mockRejectedValueOnce("socket closed");
    const { adapter, handler } = captureTool();
    await expect(handler({ command: "GET mykey" })).resolves.toMatchObject({
      content: [{ type: "text", text: "Command failed: socket closed" }],
    });
    await expect(adapter.healthCheck()).resolves.toMatchObject({ error: "socket closed" });
  });

  it("counts array replies by length and nil replies as zero", async () => {
    sendCommandMock.mockResolvedValueOnce(["f1", "a", "f2", "b"]).mockResolvedValueOnce(null);
    const { handler, recordToolCall } = captureTool();
    await handler({ command: "HGETALL h" });
    await handler({ command: "GET missing" });
    expect(recordToolCall).toHaveBeenNthCalledWith(1, expect.objectContaining({ resultCount: 4 }));
    expect(recordToolCall).toHaveBeenNthCalledWith(2, expect.objectContaining({ resultCount: 0 }));
  });

  it("omits the password when no env var is configured or it is unset", () => {
    captureTool(null);
    expect(createClientMock.mock.lastCall?.[0]).not.toHaveProperty("password");
    delete process.env.REDIS_PASSWORD;
    captureTool();
    expect(createClientMock.mock.lastCall?.[0]).not.toHaveProperty("password");
  });
});
