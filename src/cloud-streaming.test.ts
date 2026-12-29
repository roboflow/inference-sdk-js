import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudStreamingClient, CloudStreamingError, followCloudResults } from "./index";
import type { operations } from "./cloud-streaming.generated";

const credentials = { apiKey: "private-key", workspace: "test workspace" };
const client = new CloudStreamingClient(credentials);
const sourceId = "cam/1";
const groupId = "group";
const jobId = "job";
const recordingId = "record";
const idempotencyKey = "client-generated-id";
const sources = "video-sources/v1";
const camera = sources + "/cam%2F1";
const groups = sources + "/groups";
const jobs = "video-jobs/v1";
const job = jobs + "/job";
const sourceIds = ["cam/1", "cam/2"];
const body = { workflowUrl: "count", purpose: "deployment" } as const;

// Adding a new operation to the generated contract requires adding a request case here.
type Contract = {
  [K in keyof operations]: [string, string, NonNullable<Parameters<CloudStreamingClient[K]>[0]>];
};
const cases: Contract = {
  listCloudVideoSources: ["GET", sources + "?includeTemporary=false", { includeTemporary: false }],
  getCloudWorkflowInterface: ["GET", sources + "/workflow-interface?workflowUrl=a%26b", { workflowUrl: "a&b" }],
  getCloudPullCapabilities: ["GET", sources + "/pull/capabilities", {}],
  createCloudPullSource: ["POST", sources + "/pull", {
    idempotencyKey, body: { name: "Dock", url: "rtsps://camera.example.com/live", acceptTerms: true },
  }],
  getCloudPullSource: ["GET", camera + "/pull", { sourceId }],
  updateCloudPullSource: ["PATCH", camera + "/pull", { sourceId, body: { retest: true } }],
  createCloudTemporarySource: ["POST", sources + "/temporary", { idempotencyKey, body: { name: "Temp" } }],
  stopCloudTemporarySource: ["POST", camera + "/stop-session", { sourceId }],
  previewCloudVideoSource: ["POST", camera + "/preview", { sourceId, body: {} }],
  createCloudSourceRecording: ["POST", camera + "/recordings", { sourceId, body: { durationSeconds: 60 } }],
  listCloudSourceRecordings: ["GET", camera + "/recordings", { sourceId }],
  getCloudSourceRecording: ["GET", camera + "/recordings/record", { sourceId, recordingId }],
  cancelCloudSourceRecording: ["POST", camera + "/recordings/record/cancel", { sourceId, recordingId }],
  listCloudStreamGroups: ["GET", groups, {}],
  createCloudStreamGroup: ["POST", groups, { body: { name: "Dock", sourceIds } }],
  getCloudStreamGroup: ["GET", groups + "/group", { groupId }],
  renameCloudStreamGroup: ["PATCH", groups + "/group", { groupId, body: { name: "Bay" } }],
  deleteCloudStreamGroup: ["DELETE", groups + "/group", { groupId }],
  addCloudStreamGroupSources: ["POST", groups + "/group/sources", { groupId, body: { sourceIds } }],
  removeCloudStreamGroupSources: ["POST", groups + "/group/sources/remove", { groupId, body: { sourceIds } }],
  createCloudStreamGroupJob: ["POST", groups + "/group/jobs", { groupId, idempotencyKey, body }],
  createCloudVideoJob: ["POST", camera + "/jobs", { sourceId, idempotencyKey, body }],
  listCloudVideoJobs: ["GET", jobs + "?activeOnly=true", { activeOnly: true }],
  getCloudVideoJob: ["GET", job, { jobId }],
  cancelCloudVideoJob: ["POST", job + "/cancel", { jobId }],
  setCloudVideoJobSchedule: ["PUT", job + "/schedule", { jobId, body: { schedule: null } }],
  holdCloudPreviewJob: ["POST", job + "/hold-preview", { jobId }],
  watchCloudVideoJob: ["POST", job + "/watch", { jobId, body: { output: "image" } }],
  subscribeCloudVideoJobResults: ["POST", job + "/results/subscribe", { jobId }],
  getCloudBatchResults: ["GET", job + "/results", { jobId }],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Platform requests", () => {
  for (const op of Object.keys(cases) as (keyof Contract)[]) {
    it(op, async () => {
      const [method, path, args] = cases[op];
      const signal = new AbortController().signal;
      const fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true },
        { status: op === "createCloudVideoJob" ? 201 : 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const call = client[op].bind(client) as (options: typeof args) => Promise<unknown>;
      expect(await call({ ...args, signal })).toEqual({ ok: true });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url.href).toBe("https://api.roboflow.com/test%20workspace/" + path);
      expect(init.method).toBe(method);
      expect(init.signal).toBe(signal);
      expect(init.headers.Authorization).toBe("Bearer private-key");
      expect(init.headers["Idempotency-Key"]).toBe("idempotencyKey" in args ? args.idempotencyKey : undefined);
      expect(init.body).toBe("body" in args ? JSON.stringify(args.body) : undefined);
    });
  }

  it("supports a regional API origin, omits unset filters and keeps the key private", async () => {
    const eu = new CloudStreamingClient({ ...credentials, apiBaseUrl: "https://api.roboflow.eu/" });
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ sources: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await eu.listCloudVideoSources();
    expect(fetchMock.mock.calls[0][0].href).toBe("https://api.roboflow.eu/test%20workspace/" + sources);
    expect(JSON.stringify(eu)).not.toContain(credentials.apiKey);
  });

  it("rejects insecure API origins, empty keys and dot segments", () => {
    expect(() => new CloudStreamingClient({ ...credentials, apiBaseUrl: "http://example.com" })).toThrow();
    expect(() => client.createCloudVideoJob({ sourceId, body, idempotencyKey: "" })).toThrow();
    expect(() => client.getCloudVideoJob({ jobId: ".." })).toThrow();
  });

  it("surfaces status and retry headers without echoing credentials or retrying writes", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("secret", {
      status: 429, headers: { "Retry-After": "30" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const request = client.createCloudVideoJob({ sourceId, idempotencyKey, body });
    await expect(request).rejects.toBeInstanceOf(CloudStreamingError);
    await expect(request).rejects.toMatchObject({ status: 429, retryAfter: "30" });
    await expect(request).rejects.not.toThrow("secret");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("live results", () => {
  const grant = { jobId, state: "running", ended: false, executionGeneration: 1,
    eventsUrl: "wss://processor.example/events?job=job", accessToken: "scoped-token" };

  it("waits, resumes the same generation, resets the cursor on restart and follows a successor", async () => {
    vi.useFakeTimers();
    const subscribe = vi.spyOn(client, "subscribeCloudVideoJobResults")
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
      [grant.eventsUrl, grant.accessToken], [grant.eventsUrl + "&after=42", grant.accessToken],
      [grant.eventsUrl, grant.accessToken],
    ]);
    expect(onMessage).toHaveBeenCalledTimes(3);
    expect(subscribe).toHaveBeenLastCalledWith({ jobId: "next", signal });
  });

  it.each(["sync", "async"])("sends only the scoped grant and propagates %s callback errors", async mode => {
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
    await expect(followCloudResults(client, { jobId, signal, onMessage })).rejects.toThrow("missed results");
    expect(onMessage).toHaveBeenCalledWith({ type: "gap", fromSeq: 2, toSeq: 4 });
    expect(opened).toEqual([grant.eventsUrl + "&access_token=scoped-token"]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not send credentials to an insecure feed", async () => {
    vi.spyOn(client, "subscribeCloudVideoJobResults").mockResolvedValue({
      ...grant, eventsUrl: "ws://processor.example/events",
    });
    const signal = new AbortController().signal;
    const connect = vi.fn();
    await expect(followCloudResults(client, { jobId, signal, connect, onMessage: vi.fn() }))
      .rejects.toThrow("secure");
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
