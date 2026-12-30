import { followCloudResults, wait, type CloudResultMessage } from "./cloud-results";
import { CloudStreamingError, type ResultGrant } from "./cloud-streaming";

export interface StreamOptions {
  /** A camera stream owned by this session, or a connected source ID. */
  source: MediaStream | string;
  connector: { readonly proxyUrl: string };
  /** The proxy authorizes the Workflow and source before allocating a preview. */
  workflow: string;
  resultsTransport?: "websocket" | "polling";
  /** Request playback of the visualization selected by the proxy. */
  video?: boolean;
  onData?: (
    outputs: Record<string, unknown>,
    event: Extract<CloudResultMessage, { type: "result" }>,
  ) => void | Promise<void>;
  onGap?: (fromSeq: number, toSeq: number) => void | Promise<void>;
  signal?: AbortSignal;
}

function mediaUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid media grant");
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Expected a secure media grant");
  return url;
}

// TypeScript 5.3 predates AbortSignal.any in the DOM declarations.
function bounded(signal: AbortSignal, timeout: AbortSignal) {
  const signals = AbortSignal as typeof AbortSignal & { any(signals: AbortSignal[]): AbortSignal };
  return signals.any([signal, timeout]);
}

async function negotiate(peer: RTCPeerConnection, endpoint: string, signal: AbortSignal) {
  const url = mediaUrl(endpoint);
  const deadline = bounded(signal, AbortSignal.timeout(25000));
  await peer.setLocalDescription(await peer.createOffer());
  while (peer.iceGatheringState !== "complete") {
    deadline.throwIfAborted();
    await wait(50, deadline);
  }
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/sdp" },
    body: peer.localDescription!.sdp,
    signal: deadline,
    redirect: "error",
    credentials: "omit",
  });
  if (!response.ok) throw new CloudStreamingError(response.status, "media negotiation");
  const location = response.headers.get("location");
  if (location) {
    const resource = new URL(location, url);
    if (resource.origin !== url.origin) throw new Error("Unexpected media session origin");
    const release = () => {
      void fetch(resource, {
        method: "DELETE",
        credentials: "omit",
        redirect: "error",
        keepalive: true,
      }).catch(() => {});
    };
    if (signal.aborted) release();
    else signal.addEventListener("abort", release, { once: true });
  }
  await peer.setRemoteDescription({ type: "answer", sdp: await response.text() });
  while (peer.connectionState !== "connected") {
    deadline.throwIfAborted();
    if (["failed", "closed"].includes(peer.connectionState)) throw new Error("Media connection failed");
    await wait(100, deadline);
  }
}

/** Start a metered preview. Await done for runtime errors and cleanup() to stop. */
export async function useStream(options: StreamOptions) {
  const { source, workflow, connector, video, onData, onGap } = options;
  const local = typeof source === "string" ? undefined : source;
  const sourceId = typeof source === "string" ? source : undefined;
  const sessionId = crypto.randomUUID();
  const controller = new AbortController();
  const { signal } = controller;
  const peers = new Set<RTCPeerConnection>();
  let sessionToken: string | undefined;
  let completed = false;
  let allocation: Promise<unknown> | undefined;
  let closing: Promise<void> | undefined;
  let failure: unknown;
  let remote: MediaStream | undefined;

  async function call<T>(action: string): Promise<T> {
    const body = JSON.stringify({
      action,
      sessionId,
      sessionToken,
      ...(action === "open" ? { workflow, sourceId } : {}),
    });
    const durable = action === "open" || action === "start" || action === "close";
    const request = async () => {
      const timeout = AbortSignal.timeout(35000);
      const response = await fetch(connector.proxyUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal: durable ? timeout : bounded(signal, timeout),
        keepalive: action === "close",
        body,
      });
      if (action === "close" && [204, 404, 410].includes(response.status)) return {};
      if (!response.ok) throw new CloudStreamingError(response.status, action);
      return response.json();
    };
    const data = await request().catch(async (error) => {
      // A proxy response may be lost after the allocation commits. Reuse the
      // exact same session and token so another replica can replay it.
      if (!durable || error instanceof CloudStreamingError) throw error;
      return request();
    });
    if (typeof data?.sessionToken === "string") sessionToken = data.sessionToken;
    return data;
  }

  function allocate<T>(action: "open" | "start"): Promise<T> {
    signal.throwIfAborted();
    const pending = call<T>(action);
    allocation = pending;
    return pending;
  }

  function cleanup(): Promise<void> {
    if (!closing) {
      closing = Promise.resolve().then(async () => {
        if (!allocation) return;
        // Stop media immediately, but let the bounded allocation finish or replay.
        // Only its signed response identifies the resource to close on another replica.
        await allocation.catch(() => {});
        await call("close");
      });
      controller.abort();
      for (const peer of peers) peer.close();
      local?.getTracks().forEach((track) => track.stop());
      remote?.getTracks().forEach((track) => track.stop());
    }
    return closing;
  }

  function stop(error?: unknown) {
    if (!signal.aborted) {
      failure = error;
      void cleanup().catch(() => {}); // Report cleanup failures via done.
    }
  }

  function makePeer() {
    const peer = new RTCPeerConnection();
    peers.add(peer);
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "failed") stop(new Error("Media connection failed"));
    };
    return peer;
  }

  async function playback() {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const peer = makePeer();
      const stream = new MediaStream();
      peer.ontrack = ({ track }) => stream.addTrack(track);
      peer.addTransceiver("video", { direction: "recvonly" });
      const attemptController = new AbortController();
      try {
        const { whepUrl } = await call<{ whepUrl: string }>("watch");
        await negotiate(peer, whepUrl, bounded(signal, attemptController.signal));
        remote = stream;
        return;
      } catch (error) {
        attemptController.abort();
        peers.delete(peer);
        peer.close();
        if (
          !(error instanceof CloudStreamingError) ||
          ![404, 409, 503].includes(error.status) ||
          attempt >= 8
        )
          throw error;
        await wait(2000, signal);
      }
    }
  }

  async function renew() {
    while (!signal.aborted) {
      await wait(30000, signal);
      if (signal.aborted) return;
      if (local && !local.getVideoTracks().some((track) => track.readyState === "live")) {
        throw new Error("Webcam capture ended");
      }
      await call("hold");
      if (remote) await call("watch");
    }
  }

  try {
    options.signal?.throwIfAborted();
    options.signal?.addEventListener("abort", () => stop(), { once: true, signal });
    if (
      options.resultsTransport !== undefined &&
      !["websocket", "polling"].includes(options.resultsTransport)
    ) {
      throw new TypeError("Expected websocket or polling");
    }
    if (!workflow?.trim() || sourceId?.trim() === "" || !connector.proxyUrl)
      throw new TypeError("Expected a Workflow, camera and proxy");
    const track = local?.getVideoTracks()[0];
    if (local && track?.readyState !== "live") throw new Error("Expected a live video track");
    track?.addEventListener("ended", () => stop(new Error("Webcam capture ended")), { once: true, signal });
    window.addEventListener("pagehide", () => stop(), { once: true, signal });
    const grant = await allocate<{ whipUrl?: string }>("open");
    signal.throwIfAborted();
    if (track) {
      if (!grant.whipUrl) throw new Error("Missing publishing grant");
      const peer = makePeer();
      const sender = peer.addTransceiver(track, { direction: "sendonly" });
      const codecs = RTCRtpSender.getCapabilities("video")?.codecs;
      if (codecs && sender.setCodecPreferences) {
        const rank = (codec: (typeof codecs)[number]) =>
          codec.mimeType.toLowerCase() !== "video/h264"
            ? 2
            : codec.sdpFmtpLine?.includes("packetization-mode=1")
              ? 0
              : 1;
        sender.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
      }
      await negotiate(peer, grant.whipUrl, signal);
    }
    const { jobId } = await allocate<{ jobId: string }>("start");
    signal.throwIfAborted();
    void renew().catch(stop);
    let markRunning!: () => void;
    const running = new Promise<void>((resolve) => {
      markRunning = resolve;
    });
    signal.addEventListener("abort", markRunning, { once: true });
    const feed = followCloudResults(
      {
        async subscribeCloudVideoJobResults() {
          const result = await call<ResultGrant>("results");
          if (result.state === "running") markRunning();
          // A claimed processor may accept result subscriptions before video is ready.
          if (video && !remote && !result.ended && result.state !== "running") {
            return { ...result, retryAfterSeconds: result.retryAfterSeconds ?? 1 };
          }
          // A preview owns exactly one job. Never follow a successor without
          // explicit authorization from the proxy.
          return result.ended ? { ...result, successorJobId: undefined } : result;
        },
      },
      {
        jobId,
        signal,
        transport: options.resultsTransport,
        onMessage(message) {
          if (message.type === "result")
            return onData?.(message.result.outputs as Record<string, unknown>, message);
          if (message.type === "gap") return onGap?.(message.fromSeq, message.toSeq);
        },
      },
    );
    const done = feed
      .then(() => {
        completed = !signal.aborted;
        stop();
      }, stop)
      .then(async () => {
        await cleanup().catch((error) => {
          throw failure ?? error;
        });
        if (failure) throw failure;
      });
    // The feed may fail during startup, before the caller can observe done.
    void done.catch(() => {});
    if (video) {
      await running;
      if (!completed) {
        try {
          await playback();
        } catch (error) {
          if (!completed) throw error;
        }
      }
    }
    if (!completed) signal.throwIfAborted();
    return { jobId, remoteStream: () => remote, cleanup, done };
  } catch (error) {
    // Cleanup is best-effort on startup failure. Preserve the original error.
    await cleanup().catch(() => {});
    throw failure ?? error;
  }
}
