import { expect, it } from "vitest";
import WebSocket from "ws";
import { followCloudResults } from "./cloud-results";

it("aborts a connecting Node ws without an unhandled handshake error", async () => {
  const abort = new AbortController();
  const client = {
    async subscribeCloudVideoJobResults() {
      return { eventsUrl: "wss://feed.example/events", accessToken: "test" };
    },
  };
  let closed;
  await followCloudResults(client, {
    jobId: "job",
    signal: abort.signal,
    onMessage() {},
    connect() {
      const socket = new WebSocket("ws://127.0.0.1:1");
      expect(socket.readyState).toBe(WebSocket.CONNECTING);
      closed = new Promise(resolve => socket.once("close", resolve));
      queueMicrotask(() => abort.abort());
      return socket;
    },
  });
  await closed;
  expect(abort.signal.aborted).toBe(true);
});
