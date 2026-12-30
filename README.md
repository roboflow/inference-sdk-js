# @roboflow/inference-sdk

Run a saved Workflow on a browser webcam or a connected camera using [Cloud Streaming](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming). The same package provides a browser client and a small server helper for your authenticated proxy.

Hosted Serverless Video Streaming is deprecated. Existing hosted WebRTC calls warn once per client. Use [self-hosted WebRTC](#self-hosted-webrtc) for your own Inference Server and [Cloud Jobs](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-jobs) for stored files.

## Installation

```bash
npm install @roboflow/inference-sdk
```

## Cloud Streaming quickstart

See the [Express and browser sample](https://github.com/roboflow/inferenceSampleApp) for both halves. Use a secure browser context (HTTPS or localhost) with WebRTC and `AbortSignal.any()`, and a backend with Web Crypto and native fetch such as Node.js 22. Previews consume credits, can trigger Workflow sinks and last at most one hour.

### Browser

Initialize a session with the Workflow slug your [server](#server) allows. Pass a source ID instead of a MediaStream for a camera already connected to the workspace.

```js
import { cloudStreaming, connectors } from "@roboflow/inference-sdk";

const controller = new AbortController();
document.querySelector("#stop").onclick = () => controller.abort();

const session = await cloudStreaming.useStream({
  signal: controller.signal,
  connector: connectors.withProxyUrl("/api/cloud-streaming"),
  source: await navigator.mediaDevices.getUserMedia({ video: true }),
  workflow: "my-workflow",
  video: true,
  onData(outputs, event) { console.log(event.seq, outputs); },
  onGap(first, last) { console.warn("Missed results", first, last); },
});
document.querySelector("video").srcObject = session.remoteStream();
await session.done;
```

Use a muted, autoplaying, inline video element. Omit `video` for predictions only. Camera video goes directly to the relay over WebRTC (WHIP). Processed video returns through a separate WebRTC connection (WHEP). Predictions and video arrive independently.

Results use WebSocket by default. Set `resultsTransport: "polling"` for HTTP polling. The browser uses a scoped results token, never the workspace key. Browser WebSockets carry this token in the URL, so avoid logging URLs. Reconnects resume within the same execution. WebSocket callbacks can overlap. A thrown error or rejected callback ends the preview. Aborting stops delivery without waiting for outstanding callbacks.

Stop works during startup and playback. Aborting during startup rejects `useStream()` with `AbortError`. After startup, you can also call `await session.cleanup()`. The SDK stops the supplied camera tracks. Await `session.done` to observe runtime or cleanup failures. If cleanup fails, verify the job in the dashboard. Existing connected cameras and other deployments remain in place.

### Server

Use `createPreviewHandler()` to route one camera preview per session. Keep the workspace API key and a **separate random secret** on the server. Generate the secret once with `openssl rand -hex 32` and configure the same `SESSION_SECRET` on every replica of this app. Use a different secret for each environment.

The Express example assumes JSON parsing, authentication, and a policy that lets signed-in users run one specific Workflow on their webcam or a configured connected camera. Use your own access checks in `authorize`. Return `null` to deny access. Set `IMAGE_OUTPUT` to a visualization output for playback.

```js
import { CloudStreamingClient } from "@roboflow/inference-sdk";

const cloud = new CloudStreamingClient({
  workspace: process.env.ROBOFLOW_WORKSPACE,
  apiKey: process.env.ROBOFLOW_API_KEY,
});

const handlePreview = cloud.createPreviewHandler({
  sessionSecret: process.env.SESSION_SECRET,
  authorize({ workflow, sourceId }, { ownerId }) {
    if (workflow !== process.env.WORKFLOW_SLUG) return null;
    if (sourceId && sourceId !== process.env.SOURCE_ID) return null;
    return { workflow, sourceId, videoOutput: process.env.IMAGE_OUTPUT };
  },
});

app.post("/api/cloud-streaming", requireAuth, async (req, res) => {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  const { status, headers, body } = await handlePreview(req.body, {
    ownerId: req.user.id,
    signal: controller.signal,
  });
  if (!res.destroyed) res.set(headers).status(status).json(body);
});
```

Use a stable, tenant-scoped owner ID from the authenticated request. Apply origin or CSRF protection and rate limits before the route. Each operation checks ownership and rechecks the application policy, except that the authenticated owner can still close a signed preview after policy changes. For the EU platform set `apiBaseUrl: "https://api.roboflow.eu"`. Folder-scoped keys cannot allocate a webcam.

The browser keeps a signed session token in memory. The handler binds it to the app secret, workspace, API origin, owner and session ID. Any replica with the same settings can serve the next request. Tokens are readable. Never log tokens, grants or camera URLs. Active tokens expire after two minutes and refresh on hold, up to one hour from open. An owner can close a stale session until five minutes past that hour. Signed tokens can be replayed within their lifetime. The handler reuses allocation keys for retries. Strict per-user concurrency limits and immediate token revocation require shared application state.

Stop explicitly when finished. The handler retries transient cleanup failures and waits for late allocations on disconnect. If a function dies or the browser disappears, platform leases eventually expire and processing can consume credits until stopped. A connected camera with predictions only can expire after about ten minutes because reading results does not renew playback.

For custom stateful integrations, `cloud.createPreview({ workflow, sourceId, videoOutput })` returns a server-side handle with `open`, `start`, `results`, `watch`, `hold` and `close` methods. Keep each handle private to its authenticated owner and session. Make close idempotent even if open failed. See the [loopback sample](https://github.com/roboflow/inferenceSampleApp) for the stateless handler.

## Self-hosted WebRTC

Use `webrtc.useStream`, `webrtc.useVideoFile` and `webrtc.useRtspStream` with your own Inference Server. The local demos in `examples/` assume `http://localhost:9001`. Keep private keys out of production frontends. Use `connectors.withProxyUrl` with an authenticated backend that supplies the workspace key and explicitly sets the self-hosted server URL.

### Self-hosted error handling

Both `connectors.withApiKey()` and `connectors.withProxyUrl()` throw a `WorkflowError` when the backend returns a structured error response (e.g. invalid workflow spec, missing model, block execution failure). For other failures (network errors, non-JSON responses) a plain `Error` is thrown. `WorkflowError` extends `Error`, so existing `catch` blocks keep working.

```typescript
import { webrtc, connectors, WorkflowError } from '@roboflow/inference-sdk';

try {
  const connection = await webrtc.useStream({
    source: stream,
    connector: connectors.withProxyUrl('/api/init-webrtc'),
    wrtcParams: { workflowSpec: { /* ... */ } },
    onData: (data) => console.log(data),
  });
} catch (err) {
  if (err instanceof WorkflowError) {
    // err.statusCode: HTTP status from the backend (e.g. 400)
    // err.errorData: { message, error_type, context, inner_error_type,
    //                  inner_error_message, blocks_errors }
    console.error(err.errorData.error_type, err.errorData.message);
    for (const block of err.errorData.blocks_errors ?? []) {
      console.error(`  block ${block.block_id}: ${block.property_details}`);
    }
  } else {
    console.error('Transport error:', err);
  }
}
```

For this to work with `withProxyUrl()`, your backend proxy must forward Roboflow's
error status and JSON body. The recommended pattern:

```typescript
try {
  const answer = await client.initializeWebrtcWorker({ /* ... */ });
  res.json(answer);
} catch (err) {
  if (err instanceof WorkflowError) {
    res.status(err.statusCode).json(err.errorData);
  } else {
    res.status(500).json({ message: err.message ?? 'Unknown error' });
  }
}
```

## Resources

- [Roboflow Documentation](https://docs.roboflow.com/)
- [API Authentication Guide](https://docs.roboflow.com/api-reference/authentication)
- [Workflows Documentation](https://docs.roboflow.com/workflows)

## License

See the main repository for license information.
