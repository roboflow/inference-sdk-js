import type { ResultGrant } from "./cloud-streaming";

export type CloudResultMessage =
  | { type: "hello"; protocol: 1; jobId: string; executionGeneration: number; nextSeq: number }
  | { type: "result"; seq: number; result: Record<string, unknown> }
  | { type: "gap"; fromSeq: number; toSeq: number }
  | { type: "end"; reason: "completed" | "error" | "stopped" | "replaced" };

export interface CloudResultOptions {
  transport?: "websocket" | "polling";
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

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(done, ms);
    function done() {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

// Keep observing late callback failures, but never block shutdown on user code.
async function waitForHandler(result: void | Promise<void>, signal: AbortSignal) {
  if (!result) return;
  await new Promise<void>((resolve, reject) => {
    const abort = () => resolve();
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(result)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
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

    socket.onmessage = (event) => {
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
  client: {
    subscribeCloudVideoJobResults(options: { jobId: string; signal: AbortSignal }): Promise<ResultGrant>;
  },
  { jobId, signal, onMessage, connect = openSocket, transport = "websocket" }: CloudResultOptions,
): Promise<void> {
  let generation: number | undefined;
  let after: number | undefined;
  let delay = 1000;
  let pollFailures = 0;
  while (!signal.aborted) {
    const grant = await client.subscribeCloudVideoJobResults({ jobId, signal }).catch((error) => {
      if (!signal.aborted) throw error;
    });
    if (!grant || signal.aborted) return;
    if (grant.state === "error") throw new Error("Cloud Streaming preview failed");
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
    const polling = transport === "polling";
    const endpoint = polling ? grant.pollUrl : grant.eventsUrl;
    if (!endpoint || !grant.accessToken) throw new Error("Incomplete Cloud Streaming grant");
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error("Invalid Cloud Streaming feed URL");
    }
    if (url.protocol !== (polling ? "https:" : "wss:") || url.username || url.password) {
      throw new Error("Expected a secure Cloud Streaming feed");
    }
    if (generation !== grant.executionGeneration) after = undefined;
    generation = grant.executionGeneration;
    if (polling) {
      const refresh = Date.now() + 60000;
      while (!signal.aborted && Date.now() < refresh) {
        if (after !== undefined) url.searchParams.set("cursor", String(after + 1));
        let page;
        try {
          const response = await fetch(url, {
            signal,
            redirect: "error",
            credentials: "omit",
            headers: { Authorization: "Bearer " + grant.accessToken },
          });
          if ([401, 403, 404, 408, 429].includes(response.status) || response.status >= 500) {
            if (++pollFailures >= 5) throw new Error("Cloud Streaming polling failed");
            await wait(response.status === 429 ? 5000 : 1000, signal);
            break;
          }
          if (!response.ok) throw new Error("Cloud Streaming polling failed");
          page = await response.json();
        } catch (error) {
          if (signal.aborted) return;
          // Fetch rejects transport interruptions with TypeError. Do not
          // retry malformed JSON or errors from user callbacks.
          if (!(error instanceof TypeError) || ++pollFailures >= 5) throw error;
          await wait(1000 * 2 ** (pollFailures - 1), signal);
          break;
        }
        pollFailures = 0;
        const { cursor, events } = page;
        if (!Array.isArray(events) || !Number.isSafeInteger(cursor) || cursor < events.length) {
          throw new Error("Invalid Cloud Streaming results page");
        }
        if (signal.aborted) return;
        const first = cursor - events.length;
        if (after !== undefined && first > after + 1) {
          await waitForHandler(onMessage({ type: "gap", fromSeq: after + 1, toSeq: first - 1 }), signal);
        }
        for (const [index, result] of events.entries()) {
          if (signal.aborted) return;
          await waitForHandler(onMessage({ type: "result", seq: first + index, result }), signal);
        }
        after = cursor - 1;
        await wait(1000, signal);
      }
      continue;
    }
    if (after !== undefined) url.searchParams.set("after", String(after));
    const socket = connect(url.href, grant.accessToken);
    await readFeed(socket, signal, (message) => {
      if (message.type === "hello") {
        if (
          message.protocol !== 1 ||
          message.jobId !== jobId ||
          (generation !== undefined && message.executionGeneration !== generation) ||
          !Number.isSafeInteger(message.nextSeq) ||
          message.nextSeq < 0
        ) {
          throw new Error("Invalid Cloud Streaming handshake");
        }
        after ??= message.nextSeq - 1;
      }
      if (message.type === "end" && message.reason === "error")
        throw new Error("Cloud Streaming preview failed");
      if (message.type === "gap") after = message.toSeq;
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
