import { afterEach, expect, it, vi } from "vitest";
import { CloudStreamingClient, cloudStreaming, connectors } from "./index";

const sessionSecret = "a".repeat(40);
const sessionId = crypto.randomUUID();
const owner = { ownerId: "user" };
const open = { sessionId, action: "open", workflow: "demo" };
const camera = { ...open, sourceId: "cam" };
const client = (workspace = "demo") => new CloudStreamingClient({ workspace, apiKey: "private" });
const authorize = vi.fn((request: { workflow: string; sourceId?: string }) =>
  request.workflow === "demo" ? { ...request, videoOutput: "  annotated  " } : null,
);
const handler = (workspace?: string, secret = sessionSecret) =>
  client(workspace).createPreviewHandler({ sessionSecret: secret, authorize });
function request(action: string, result: { body: object }) {
  return { action, sessionId, sessionToken: (result.body as { sessionToken: string }).sessionToken };
}
function mockPlatform() {
  const send = vi.fn(async (url: string, _init: RequestInit) => {
    if (url.endsWith("/temporary"))
      return Response.json({ sourceId: "tmp", whipUrl: "https://relay/publish" });
    if (url.endsWith("/jobs")) return Response.json({ job: { id: "job" } });
    if (url.endsWith("/hold-preview")) return Response.json({ held: true });
    if (url.endsWith("/watch")) return Response.json({ whepUrl: "https://relay/watch" });
    if (url.endsWith("/subscribe"))
      return Response.json({
        jobId: "job",
        state: "running",
        ended: false,
        accessToken: "feed",
        secret: "hidden",
      });
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", send);
  return send;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("reconstructs each operation on a new replica and never trusts browser resource IDs", async () => {
  const send = mockPlatform();
  const opened = await handler()(open, owner);
  expect(opened.headers["Cache-Control"]).toBe("no-store");
  const started = await handler()(request("start", opened), owner);
  expect(started.body).toMatchObject({ jobId: "job" });
  const run = async (action: string) =>
    handler()({ ...request(action, started), jobId: "other", sourceId: "other" }, owner);
  expect((await run("results")).body).toEqual({
    jobId: "job",
    state: "running",
    ended: false,
    accessToken: "feed",
  });
  expect((await run("watch")).body).toEqual({ whepUrl: "https://relay/watch" });
  const held = await run("hold");
  expect((await handler()(request("close", held), owner)).status).toBe(200);
  expect(send.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/demo/video-sources/v1/temporary",
    "/demo/video-sources/v1/tmp/jobs",
    "/demo/video-jobs/v1/job/results/subscribe",
    "/demo/video-jobs/v1/job/watch",
    "/demo/video-jobs/v1/job/hold-preview",
    "/demo/video-jobs/v1/job/cancel",
    "/demo/video-sources/v1/tmp/stop-session",
  ]);
  expect(JSON.parse(String(send.mock.calls[1][1].body)).imageOutput).toBe("annotated");
  expect(JSON.parse(String(send.mock.calls[3][1].body)).output).toBe("annotated");
  expect(authorize).toHaveBeenCalledTimes(5);
  const payload = atob(
    request("start", opened).sessionToken.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"),
  );
  expect(payload).not.toMatch(/private|https|publish|accessToken|user/);
});

it("binds tickets to a session, owner, workspace and secret and checks current policy", async () => {
  const send = mockPlatform();
  const start = request("start", await handler()(camera, owner));
  for (const [body, context] of [
    [{ ...start, sessionToken: "x" + start.sessionToken }, owner],
    [{ ...start, sessionToken: start.sessionToken + ".more" }, owner],
    [{ ...start, sessionId: crypto.randomUUID() }, owner],
    [start, { ownerId: "other" }],
    [{ action: "start", sessionId }, owner],
  ] as const)
    expect((await handler()(body, context)).status).toBe(403);
  expect((await handler("other")(start, owner)).status).toBe(403);
  expect((await handler("demo", "b".repeat(40))(start, owner)).status).toBe(403);
  expect((await handler()(open, { ownerId: "" })).status).toBe(401);
  expect((await handler()({ ...start, action: "results" }, owner)).status).toBe(409);
  expect((await handler()({ ...start, action: "constructor" }, owner)).status).toBe(400);
  expect((await handler()({ ...open, sessionId: "invalid" }, owner)).status).toBe(400);
  expect(() => handler("demo", "weak")).toThrow();
  authorize.mockReturnValueOnce(null);
  expect((await handler()(start, owner)).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
});

it("uses stable, owner-specific idempotency keys on duplicated allocations", async () => {
  const send = mockPlatform();
  for (const ctx of [owner, owner, { ownerId: "other" }]) {
    const started = await handler()(request("start", await handler()(open, ctx)), ctx);
    expect((await handler()(request("start", started), ctx)).status).toBe(409);
  }
  const keys = send.mock.calls.map(([, init]) => (init.headers as Record<string, string>)["Idempotency-Key"]);
  expect(keys.slice(0, 2)).toEqual(keys.slice(2, 4));
  expect(new Set(keys).size).toBe(4);
});

it("expires startup and active tickets, renews on hold and allows late owner cleanup", async () => {
  vi.useFakeTimers();
  const send = mockPlatform();
  const opened = await handler()(camera, owner);
  const started = await handler()(request("start", opened), owner);
  vi.advanceTimersByTime(90000);
  const held = await handler()(request("hold", started), owner);
  vi.advanceTimersByTime(35000);
  expect((await handler()(request("start", opened), owner)).status).toBe(403);
  expect((await handler()(request("results", started), owner)).status).toBe(403);
  expect((await handler()(request("results", held), owner)).status).toBe(200);
  expect((await handler()(request("close", started), owner)).status).toBe(200);
  vi.advanceTimersByTime(3900000);
  expect((await handler()(request("close", held), owner)).status).toBe(403);
  expect(send).toHaveBeenCalledTimes(3);
});

it("waits for a late allocation and releases it on interruption", async () => {
  const send = mockPlatform();
  const controller = new AbortController();
  send.mockImplementationOnce(async () => {
    controller.abort();
    return Response.json({ sourceId: "tmp", whipUrl: "https://relay/publish" });
  });
  expect((await handler()(open, { ...owner, signal: controller.signal })).status).toBe(499);
  expect(send.mock.calls[1][0]).toMatch(/tmp\/stop-session$/);
});

it.each([404, 410, 403, 503])(
  "bounds cleanup for status %s without blocking another session",
  async (status) => {
    const send = mockPlatform();
    const started = await handler()(request("start", await handler()(camera, owner)), owner);
    send.mockImplementation(async () => new Response(null, { status }));
    expect((await handler()(request("close", started), owner)).status).toBe(
      [404, 410].includes(status) ? 200 : status,
    );
    expect(send).toHaveBeenCalledTimes(status === 503 ? 4 : 2);
    expect((await handler()({ ...camera, sessionId: crypto.randomUUID() }, owner)).status).toBe(200);
  },
);

it("allows cleanup after a policy change but refuses fresh access and another owner's close", async () => {
  const send = mockPlatform();
  const started = await handler()(request("start", await handler()(camera, owner)), owner);
  authorize.mockReturnValueOnce(null);
  expect((await handler()(request("watch", started), owner)).status).toBe(403);
  expect((await handler()(request("close", started), { ownerId: "stranger" })).status).toBe(403);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await handler()(request("close", started), owner)).status).toBe(200);
  expect(send.mock.calls[1][0]).toMatch(/job\/cancel$/);
});

it("does not extend a preview beyond its original hour", async () => {
  vi.useFakeTimers();
  mockPlatform();
  let current = await handler()(request("start", await handler()(camera, owner)), owner);
  for (let minute = 1; minute < 60; minute++) {
    vi.advanceTimersByTime(60000);
    current = await handler()(request("hold", current), owner);
    expect(current.status).toBe(200);
  }
  vi.advanceTimersByTime(60000);
  expect((await handler()(request("hold", current), owner)).status).toBe(403);
});

it("keeps successor metadata on a grant without switching the preview's cleanup target", async () => {
  const send = mockPlatform();
  const preview = client().createPreview({ workflow: "demo", sourceId: "cam" });
  await preview.start();
  send.mockResolvedValueOnce(
    Response.json({ jobId: "job", state: "completed", ended: true, successorJobId: "other" }),
  );
  expect((await preview.results()).successorJobId).toBe("other");
  await preview.close();
  expect(send.mock.calls[2][0]).toMatch(/job\/cancel$/);
});

it.each(["open", "start", "lost start"])(
  "releases a committed allocation when Stop races %s delivery",
  async (race) => {
    const platform = mockPlatform();
    const first = handler();
    const second = handler();
    const controller = new AbortController();
    const actions: string[] = [];
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url !== "/preview") return platform(url, init);
      const body = JSON.parse(String(init.body));
      actions.push(body.action);
      const replica = actions.length % 2 ? first : second;
      const result = await replica(body, { ...owner, signal: init.signal ?? undefined });
      if (!controller.signal.aborted && race.endsWith(body.action)) {
        // The proxy finished, but the browser hasn't received the signed ticket yet.
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 0));
        init.signal?.throwIfAborted();
        if (race === "lost start") throw new TypeError("response lost");
      }
      return Response.json(result.body, { status: result.status });
    });
    const source =
      race === "open"
        ? ({
            getVideoTracks: () => [Object.assign(new EventTarget(), { readyState: "live" })],
            getTracks: () => [],
          } as unknown as MediaStream)
        : "cam";
    await expect(
      cloudStreaming.useStream({
        source,
        workflow: "demo",
        connector: connectors.withProxyUrl("/preview"),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    const paths = platform.mock.calls.map(([url]) => new URL(url).pathname);
    if (race === "open") {
      expect(actions).toEqual(["open", "close"]);
      expect(paths).toEqual(["/demo/video-sources/v1/temporary", "/demo/video-sources/v1/tmp/stop-session"]);
    } else {
      expect(actions).toEqual(
        race === "lost start" ? ["open", "start", "start", "close"] : ["open", "start", "close"],
      );
      expect(paths.filter((path) => path.endsWith("/cancel"))).toEqual(["/demo/video-jobs/v1/job/cancel"]);
      if (race === "lost start")
        expect(platform.mock.calls[0][1].headers).toEqual(platform.mock.calls[1][1].headers);
    }
  },
);
