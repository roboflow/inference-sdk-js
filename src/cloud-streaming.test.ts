import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudStreamingClient, CloudStreamingError } from "./index";
import { followCloudResults } from "./cloud-results";
import type { ResultGrant } from "./cloud-streaming";

const credentials = { apiKey: "private-key", workspace: "test workspace" };
const jobId = "job";
const client = {
  async subscribeCloudVideoJobResults(): Promise<ResultGrant> {
    throw new Error("unexpected subscription");
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("live results", () => {
  const grant = {
    jobId,
    state: "running",
    ended: false,
    executionGeneration: 1,
    eventsUrl: "wss://processor.example/events?job=job",
    accessToken: "scoped-token",
  };

  it("waits, resumes the same generation, resets the cursor on restart and follows a successor", async () => {
    vi.useFakeTimers();
    const subscribe = vi
      .spyOn(client, "subscribeCloudVideoJobResults")
      .mockResolvedValueOnce({ jobId, state: "queued", retryAfterSeconds: 2, ended: false })
      .mockResolvedValueOnce(grant)
      .mockResolvedValueOnce(grant)
      .mockResolvedValueOnce({ ...grant, executionGeneration: 2 })
      .mockResolvedValueOnce({ jobId, state: "done", ended: true, successorJobId: "next" })
      .mockResolvedValueOnce({ jobId: "next", state: "done", ended: true });
    const connect = vi.fn(() => {
      const socket = { close: vi.fn() } as unknown as WebSocket;
      queueMicrotask(() => {
        socket.onmessage?.(new MessageEvent("message", { data: '{"type":"result","seq":42,"result":{}}' }));
        socket.onclose?.({} as CloseEvent);
      });
      return socket;
    });
    const onMessage = vi.fn();
    const signal = new AbortController().signal;
    const task = followCloudResults(client, { jobId, signal, connect, onMessage });
    await vi.runAllTimersAsync();
    await task;
    expect(connect.mock.calls).toEqual([
      [grant.eventsUrl, grant.accessToken],
      [grant.eventsUrl + "&after=42", grant.accessToken],
      [grant.eventsUrl, grant.accessToken],
    ]);
    expect(onMessage).toHaveBeenCalledTimes(3);
    expect(subscribe).toHaveBeenLastCalledWith({ jobId: "next", signal });
  });

  it.each(["sync", "async"])(
    "sends only the scoped grant and propagates %s callback errors",
    async (mode) => {
      vi.spyOn(client, "subscribeCloudVideoJobResults").mockResolvedValue(grant);
      const close = vi.fn();
      const opened: string[] = [];
      class FakeFeed {
        close = close;
        onmessage?: (message: { data: string }) => void;
        constructor(url: string) {
          opened.push(url);
          queueMicrotask(() => this.onmessage?.({ data: '{"type":"gap","fromSeq":2,"toSeq":4}' }));
        }
      }
      vi.stubGlobal("WebSocket", FakeFeed);
      const signal = new AbortController().signal;
      const onMessage = vi.fn(() => {
        const error = new Error("missed results");
        if (mode === "async") return Promise.reject(error);
        throw error;
      });
      await expect(followCloudResults(client, { jobId, signal, onMessage })).rejects.toThrow(
        "missed results",
      );
      expect(onMessage).toHaveBeenCalledWith({ type: "gap", fromSeq: 2, toSeq: 4 });
      expect(opened).toEqual([grant.eventsUrl + "&access_token=scoped-token"]);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it("does not send credentials to an insecure feed", async () => {
    vi.spyOn(client, "subscribeCloudVideoJobResults").mockResolvedValue({
      ...grant,
      eventsUrl: "ws://processor.example/events",
    });
    const signal = new AbortController().signal;
    const connect = vi.fn();
    await expect(followCloudResults(client, { jobId, signal, connect, onMessage: vi.fn() })).rejects.toThrow(
      "secure",
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it("closes the feed when aborted without canceling the job", async () => {
    const abort = new AbortController();
    const close = vi.fn();
    vi.spyOn(client, "subscribeCloudVideoJobResults").mockResolvedValue(grant);
    const connect = () => {
      queueMicrotask(() => abort.abort());
      return { close } as unknown as WebSocket;
    };
    await followCloudResults(client, { jobId, signal: abort.signal, connect, onMessage: vi.fn() });
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("preview proxy", () => {
  it("keeps the workspace key server-side and cancels only its own preview", async () => {
    const responses = [{ job: { id: "owned" } }, { whepUrl: "https://relay/watch", secret: "private" }, {}];
    const send = vi.fn(async () => Response.json(responses.shift()));
    vi.stubGlobal("fetch", send);
    const preview = new CloudStreamingClient(credentials).createPreview({
      sourceId: "cam/1",
      workflow: "demo",
    });
    expect(await preview.open()).toEqual({});
    await preview.start();
    expect(await preview.watch()).toEqual({ whepUrl: "https://relay/watch" });
    await preview.close();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenNthCalledWith(
      1,
      "https://api.roboflow.com/test%20workspace/video-sources/v1/cam%2F1/jobs",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer private-key" }),
        body: JSON.stringify({ purpose: "preview", workflowUrl: "demo", autoSize: true }),
      }),
    );
    expect(send).toHaveBeenLastCalledWith(expect.stringMatching(/owned\/cancel$/), expect.anything());
  });
  it("releases a late webcam allocation on disconnect", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ sourceId: "tmp", whipUrl: "https://relay/whip", secret: "private" }),
      )
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal("fetch", send);
    const preview = new CloudStreamingClient(credentials).createPreview({ workflow: "demo" });
    const open = preview.open();
    const close = preview.close();
    expect(await open).toEqual({ whipUrl: "https://relay/whip" });
    await close;
    expect(send).toHaveBeenLastCalledWith(expect.stringMatching(/tmp\/stop-session$/), expect.anything());
    await expect(preview.start()).rejects.toThrow("closed");
    await expect(preview.open()).rejects.toThrow("closed");
  });
  it("rejects invalid origins and does not leak response bodies", async () => {
    expect(() => new CloudStreamingClient({ ...credentials, apiBaseUrl: "http://invalid" })).toThrow();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("secret", { status: 403 })));
    const preview = new CloudStreamingClient(credentials).createPreview({ workflow: "demo" });
    await expect(preview.open()).rejects.toBeInstanceOf(CloudStreamingError);
    await expect(preview.open()).rejects.not.toThrow("secret");
  });
});

it.each(["open", "start"])("recovers an interrupted %s response and closes the allocation", async (op) => {
  const interrupted = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new TypeError("connection lost"));
      },
    }),
    { status: 201 },
  );
  const allocation =
    op === "open" ? { sourceId: "tmp", whipUrl: "https://relay/whip" } : { job: { id: "owned" } };
  const send = vi
    .fn()
    .mockResolvedValueOnce(interrupted)
    .mockResolvedValueOnce(Response.json(allocation))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal("fetch", send);
  const preview = new CloudStreamingClient(credentials).createPreview({
    workflow: "demo",
    sourceId: op === "start" ? "cam" : undefined,
  });
  const pending = op === "open" ? preview.open() : preview.start();
  await Promise.all([pending, preview.close()]);
  expect(send).toHaveBeenCalledTimes(3);
  const [[url, init], [retryUrl, retry]] = send.mock.calls;
  expect(init.headers["Idempotency-Key"]).toBeTruthy();
  expect(retryUrl).toBe(url);
  expect(retry.headers).toEqual(init.headers);
  expect(send.mock.calls[2][0]).toMatch(op === "open" ? /tmp\/stop-session$/ : /owned\/cancel$/);
});
