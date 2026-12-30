import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InferenceHTTPClient, webrtc } from "./index";

const request = { offer: { type: "offer", sdp: "test" }, workflowSpec: {} };
const apiKey = "test-key";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ type: "answer", sdp: "ok" })));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("hosted WebRTC deprecation", () => {
  it.each([undefined, "https://serverless.roboflow.com/", "https://serverless.roboflow.eu",
    "https://serverless.roboflow.one", "https://serverless.roboflow-eu.one"])(
    "warns once per client on initial use and continues to work on %s", async serverUrl => {
      const client = InferenceHTTPClient.init({ apiKey, serverUrl });
      expect(console.warn).not.toHaveBeenCalled();
      expect(await client.initializeWebrtcWorker(request)).toMatchObject({ sdp: "ok" });
      await client.initializeWebrtcWorker(request);
      expect(console.warn).toHaveBeenCalledOnce();
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/deprecated.*Cloud Streaming.*Cloud Jobs/));
      expect(fetch).toHaveBeenCalledTimes(2);
    });

  it.each(["http://localhost:9001", "https://my-edge.example.com",
    "https://serverless.roboflow.com.example.com", "/api/local"])(
    "leaves self-hosted and proxy endpoints alone on %s", async serverUrl => {
      await InferenceHTTPClient.init({ apiKey, serverUrl }).initializeWebrtcWorker(request);
      expect(console.warn).not.toHaveBeenCalled();
    });

  it("terminates self-hosted sessions at the original server", async () => {
    const serverUrl = "http://localhost:9001";
    const connection = new webrtc.RFWebRTCConnection(
      { connectionState: "closed" } as RTCPeerConnection,
      Promise.resolve({} as MediaStream), "pipeline", apiKey, new EventTarget() as RTCDataChannel,
      { serverUrl },
    );
    await connection.cleanup();
    expect(fetch).toHaveBeenCalledWith(
      serverUrl + "/inference_pipelines/pipeline/terminate?api_key=test-key",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
