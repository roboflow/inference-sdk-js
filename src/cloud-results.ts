import type { CloudStreamingClient } from "./cloud-streaming";

export type CloudResultMessage =
  | { type: "hello"; protocol: 1; jobId: string; executionGeneration: number; nextSeq: number }
  | { type: "result"; seq: number; result: Record<string, unknown> }
  | { type: "gap"; fromSeq: number; toSeq: number }
  | { type: "end"; reason: "completed" | "error" | "stopped" | "replaced" };

export interface CloudResultOptions {
  jobId: string;
  /** Abort to close the viewer without stopping the processing job. */
  signal: AbortSignal;
  /** Handlers may overlap. A thrown error or rejected promise ends the feed. */
  onMessage: (message: CloudResultMessage) => void | Promise<void>;
  /** Use a custom transport to send the short-lived feed token as a Bearer header. */
  connect?: (eventsUrl: string, accessToken: string) => WebSocket;
}

function openSocket(eventsUrl: string, accessToken: string): WebSocket {
  // Native WebSocket has no header option. Use only the scoped results grant.
  const url = new URL(eventsUrl);
  url.searchParams.set("access_token", accessToken);
  return new WebSocket(url.href);
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timeout = setTimeout(done, ms);
    function done() {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function readFeed(socket: WebSocket, signal: AbortSignal, receive: CloudResultOptions["onMessage"]) {
  return new Promise<void>((resolve, reject) => {
    let closed = false;
    let pending = 0;
    function complete() {
      signal.removeEventListener("abort", abort);
      resolve();
    }

    function abort() {
      finish();
      complete();
    }

    function finish() {
      if (closed) return;
      closed = true;
      socket.onmessage = socket.onclose = null;
      // Node ws emits an error asynchronously when close interrupts a handshake.
      socket.onerror = () => {};
      socket.close();
      if (!pending) complete();
    }

    function fail(error: unknown) {
      signal.removeEventListener("abort", abort);
      reject(error);
      finish();
    }

    socket.onmessage = event => {
      try {
        const result = receive(JSON.parse(event.data));
        if (result) {
          pending++;
          Promise.resolve(result).then(() => {
            pending--;
            if (closed && !pending) complete();
          }, fail);
        }
      } catch (error) {
        fail(error);
      }
    };
    socket.onclose = finish;
    socket.onerror = finish;
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) finish();
  });
}

/**
 * Follow a running job until it ends or the signal aborts. Re-subscribe after
 * each socket close, and resume within the same execution when possible.
 * API errors and errors from onMessage propagate to the caller.
 */
export async function followCloudResults(
  client: CloudStreamingClient,
  { jobId, signal, onMessage, connect = openSocket }: CloudResultOptions,
): Promise<void> {
  let generation: number | undefined;
  let after: number | undefined;
  let delay = 1000;
  while (!signal.aborted) {
    const grant = await client.subscribeCloudVideoJobResults({ jobId, signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
    if (!grant || signal.aborted) return;
    if (grant.ended) {
      if (!grant.successorJobId) return;
      jobId = grant.successorJobId;
      after = undefined;
      await wait(1000, signal);
      continue;
    }
    if (grant.retryAfterSeconds !== undefined) {
      await wait(Math.max(1, grant.retryAfterSeconds) * 1000, signal);
      continue;
    }
    if (!grant.eventsUrl || !grant.accessToken) throw new Error("Incomplete Cloud Streaming grant");
    let url: URL;
    try {
      url = new URL(grant.eventsUrl);
    } catch {
      throw new Error("Invalid Cloud Streaming feed URL");
    }
    if (url.protocol !== "wss:") throw new Error("Expected a secure Cloud Streaming feed");
    if (grant.executionGeneration === undefined || generation !== grant.executionGeneration) after = undefined;
    generation = grant.executionGeneration;
    if (after !== undefined) url.searchParams.set("after", String(after));
    const socket = connect(url.href, grant.accessToken);
    await readFeed(socket, signal, message => {
      if (message.type === "result") {
        after = message.seq;
        delay = 1000;
      }
      return onMessage(message);
    });
    if (signal.aborted) return;
    await wait(delay, signal);
    delay = Math.min(delay * 2, 30000);
  }
}
