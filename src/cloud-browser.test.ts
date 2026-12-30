import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudStreaming, connectors, CloudStreamingClient } from "./index";
import { followCloudResults } from "./cloud-results";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const grant = {
  jobId: "preview",
  state: "running",
  ended: false,
  executionGeneration: 1,
  pollUrl: "https://processor.example/poll?job=preview",
  eventsUrl: "wss://processor.example/events?job=preview",
  accessToken: "feed",
};

function proxy(respond: (action: string) => object) {
  vi.stubGlobal("window", new EventTarget());
  const actions: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("/preview");
      const { action } = JSON.parse(String(init.body));
      actions.push(action);
      return Response.json(respond(action));
    }),
  );
  return actions;
}
const options = { source: "camera", workflow: "example", connector: connectors.withProxyUrl("/preview") };

describe("browser session", () => {
  it("rejects workspace clients in a browser", () => {
    vi.stubGlobal("window", new EventTarget());
    expect(() => new CloudStreamingClient({ workspace: "demo", apiKey: "private" })).toThrow("server");
  });
  it("stops while a video job is still queued without requesting a watch grant", async () => {
    const controller = new AbortController();
    const actions = proxy((action) => {
      if (action === "results") {
        queueMicrotask(() => controller.abort());
        return { state: "queued", retryAfterSeconds: 1 };
      }
      return { jobId: "preview" };
    });
    await expect(
      cloudStreaming.useStream({ ...options, video: true, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(actions).toEqual(["open", "start", "results", "close"]);
  });
  it("cancels on a terminal error and closes at most once", async () => {
    const actions = proxy((action) =>
      action === "results" ? { ended: true, state: "error" } : { jobId: "preview" },
    );
    const session = await cloudStreaming.useStream(options);
    await expect(session.done).rejects.toThrow("preview failed");
    await session.cleanup();
    expect(actions).toEqual(["open", "start", "results", "close"]);
  });
  it("releases the supplied webcam when a proxy refuses allocation", async () => {
    vi.stubGlobal("window", new EventTarget());
    const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn() });
    const source = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
        .mockResolvedValueOnce(Response.json({})),
    );
    await expect(cloudStreaming.useStream({ ...options, source })).rejects.toMatchObject({ status: 403 });
    expect(track.stop).toHaveBeenCalledOnce();
  });
  it("polls with only the results grant, emits gaps and resumes at the cursor", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ cursor: 2, events: [{ outputs: {} }] }))
      .mockResolvedValueOnce(Response.json({ cursor: 5, events: [{ outputs: {} }] }));
    vi.stubGlobal("fetch", send);
    const onMessage = vi.fn((message) => {
      if (message.seq === 4) controller.abort();
    });
    const run = followCloudResults(
      { subscribeCloudVideoJobResults: async () => grant },
      { jobId: "preview", signal: controller.signal, transport: "polling", onMessage },
    );
    await vi.runAllTimersAsync();
    await run;
    expect(onMessage.mock.calls.map(([event]) => event.type)).toEqual(["result", "gap", "result"]);
    expect(onMessage).toHaveBeenCalledWith({ type: "gap", fromSeq: 2, toSeq: 3 });
    expect(send.mock.calls[1][0].searchParams.get("cursor")).toBe("2");
    expect(send.mock.calls[1][1]).toMatchObject({
      headers: { Authorization: "Bearer feed" },
      redirect: "error",
      credentials: "omit",
    });
  });
  it("resumes when disconnected after hello and before the first result", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const urls: string[] = [];
    const run = followCloudResults(
      { subscribeCloudVideoJobResults: async () => grant },
      {
        jobId: "preview",
        signal: abort.signal,
        onMessage: vi.fn(),
        connect(url) {
          urls.push(url);
          const socket = { close: vi.fn() } as unknown as WebSocket;
          queueMicrotask(() => {
            if (urls.length > 1) {
              abort.abort();
              return;
            }
            socket.onmessage?.(
              new MessageEvent("message", {
                data: JSON.stringify({
                  type: "hello",
                  protocol: 1,
                  executionGeneration: 1,
                  jobId: "preview",
                  nextSeq: 1,
                }),
              }),
            );
            socket.onclose?.({} as CloseEvent);
          });
          return socket;
        },
      },
    );
    await vi.runAllTimersAsync();
    await run;
    expect(urls).toEqual([grant.eventsUrl, grant.eventsUrl + "&after=0"]);
  });
});

it.each(["onData", "onGap"])("finishes on abort even with pending %s in polling", async (handler) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let rejectLate!: (error: Error) => void;
  const pending = vi.fn(
    () =>
      new Promise<void>((_, reject) => {
        rejectLate = reject;
      }),
  );
  vi.stubGlobal("window", new EventTarget());
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ jobId: "preview" }))
    .mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(Response.json({ cursor: 1, events: [{ outputs: {} }] }));
  if (handler === "onGap") {
    send.mockResolvedValueOnce(Response.json({ cursor: 4, events: [{ outputs: {} }] }));
  }
  send.mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal("fetch", send);
  const session = await cloudStreaming.useStream({
    ...options,
    resultsTransport: "polling",
    signal: controller.signal,
    [handler]: pending,
  });
  await vi.advanceTimersByTimeAsync(1100);
  expect(pending).toHaveBeenCalledOnce();
  controller.abort();
  await session.done;
  expect(JSON.parse(send.mock.calls[send.mock.calls.length - 1][1].body).action).toBe("close");
  rejectLate(new Error("late handler failure"));
  await vi.advanceTimersByTimeAsync(1000);
});

it.each([404, 502])("preserves an open rejection when cleanup returns %i", async (status) => {
  vi.stubGlobal("window", new EventTarget());
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status }));
  vi.stubGlobal("fetch", send);
  await expect(cloudStreaming.useStream(options)).rejects.toMatchObject({ status: 403 });
  expect(send).toHaveBeenCalledTimes(2);
});

it("completes normally if the job ends before video starts", async () => {
  const actions = proxy((action) =>
    action === "results" ? { state: "completed", ended: true } : { jobId: "job" },
  );
  const session = await cloudStreaming.useStream({ ...options, video: true });
  await expect(session.done).resolves.toBeUndefined();
  expect(session.remoteStream()).toBeUndefined();
  expect(actions).toEqual(["open", "start", "results", "close"]);
});

it("carries the latest signed ticket and replays an interrupted start without changing its request", async () => {
  vi.stubGlobal("window", new EventTarget());
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ sessionToken: "opened" }))
    .mockRejectedValueOnce(new TypeError("interrupted"))
    .mockResolvedValueOnce(Response.json({ sessionToken: "started", jobId: "job" }))
    .mockResolvedValueOnce(Response.json({ state: "completed", ended: true }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", send);
  const session = await cloudStreaming.useStream(options);
  await session.done;
  const bodies = send.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(bodies[1]).toEqual(bodies[2]);
  expect(bodies.map((b) => b.sessionToken)).toEqual([undefined, "opened", "opened", "started", "started"]);
});

it("refreshes the grant after a polling interruption and preserves the cursor", async () => {
  vi.useFakeTimers();
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ events: [{}], cursor: 5 }))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(Response.json({ events: [{}], cursor: 6 }));
  vi.stubGlobal("fetch", send);
  const controller = new AbortController();
  const seen: number[] = [];
  const subscribe = vi.fn(async () => grant);
  const run = followCloudResults(
    { subscribeCloudVideoJobResults: subscribe },
    {
      jobId: "preview",
      transport: "polling",
      signal: controller.signal,
      onMessage(m) {
        if (m.type === "result") {
          seen.push(m.seq);
          if (m.seq === 5) controller.abort();
        }
      },
    },
  );
  await vi.runAllTimersAsync();
  await run;
  expect(seen).toEqual([4, 5]);
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[2][0].searchParams.get("cursor")).toBe("5");
});

it("stops after five consecutive polling transport failures", async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockRejectedValue(new TypeError("offline"));
  vi.stubGlobal("fetch", send);
  const run = followCloudResults(
    { subscribeCloudVideoJobResults: async () => grant },
    { jobId: "preview", transport: "polling", signal: new AbortController().signal, onMessage: vi.fn() },
  );
  const failed = expect(run).rejects.toThrow("offline");
  await vi.runAllTimersAsync();
  await failed;
  expect(send).toHaveBeenCalledTimes(5);
});

it("resolves when a pending HTTP poll is aborted", async () => {
  const controller = new AbortController();
  vi.stubGlobal("fetch", async () => {
    controller.abort();
    throw controller.signal.reason;
  });
  await expect(
    followCloudResults(
      { subscribeCloudVideoJobResults: async () => grant },
      { jobId: "preview", transport: "polling", signal: controller.signal, onMessage: vi.fn() },
    ),
  ).resolves.toBeUndefined();
});

it("deletes an allocated WHEP resource when applying its answer fails", async () => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      iceGatheringState = "complete";
      localDescription = { sdp: "offer" };
      addTransceiver() {}
      close() {}
      async createOffer() {}
      async setLocalDescription() {}
      async setRemoteDescription() {
        throw new Error("bad answer");
      }
    },
  );
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (String(url).startsWith("https://relay.example")) {
      calls.push(String(options.method));
      return new Response("invalid", { headers: { location: "/resource" } });
    }
    const { action } = JSON.parse(String(options.body));
    calls.push(action);
    if (action === "results") return Response.json({ ...grant, retryAfterSeconds: 1 });
    return Response.json(
      action === "watch" ? { whepUrl: "https://relay.example/watch" } : { jobId: "preview" },
    );
  });
  await expect(cloudStreaming.useStream({ ...options, video: true })).rejects.toThrow("bad answer");
  expect(calls).toEqual(["open", "start", "results", "watch", "POST", "DELETE", "close"]);
});
