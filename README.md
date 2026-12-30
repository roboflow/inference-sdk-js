# @roboflow/inference-sdk

Run a saved Workflow on a browser webcam or a connected camera using [Cloud Streaming](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming). The same package provides a browser client and a small server helper for your authenticated proxy.

Hosted Serverless Video Streaming is deprecated. Existing hosted WebRTC calls warn once per client. Use [self-hosted WebRTC](#self-hosted-webrtc) for your own Inference Server and [Cloud Jobs](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-jobs) for stored files.

## Installation

```bash
npm install @roboflow/inference-sdk
```

## Cloud Streaming quickstart

See the [Express and browser sample](https://github.com/roboflow/inferenceSampleApp) for both halves. Use a secure browser context (HTTPS or localhost) and a backend with native fetch, such as Node.js 22. Previews consume credits, can trigger Workflow sinks and last at most one hour.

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

Keep the workspace key on your server. Authorize the user, Workflow and camera before creating a preview. The following creates a handle for one authorized session. Omit `sourceId` to let the browser publish a webcam, or pass a connected camera ID. Set `videoOutput` to a visualization output from the Workflow for playback.

```js
import { CloudStreamingClient } from "@roboflow/inference-sdk";

const cloud = new CloudStreamingClient({
  workspace: process.env.ROBOFLOW_WORKSPACE,
  apiKey: process.env.ROBOFLOW_API_KEY,
});

const preview = cloud.createPreview({
  workflow: process.env.WORKFLOW_SLUG,
  videoOutput: process.env.IMAGE_OUTPUT,
});
```

For the EU platform set `apiBaseUrl: "https://api.roboflow.eu"` on the client. Use a workspace key eligible for temporary sources. Folder-scoped keys cannot allocate a webcam.

The browser sends JSON POST requests to your proxy with `sessionId` and `action`. On `open` it also sends the Workflow slug and, for an existing camera, `sourceId`. Store the handle by authenticated user and session. Return the JSON from the corresponding method. Allow only these actions.

| Action | Server method | Purpose |
| --- | --- | --- |
| open | `preview.open()` | Issue one WHIP grant for a temporary webcam or use an existing camera. |
| start | `preview.start()` | Start one preview and return its job ID. |
| results | `preview.results()` | Issue a scoped results grant or report job status. |
| watch | `preview.watch()` | Issue or renew a WHEP playback grant. |
| hold | `preview.hold()` | Renew a temporary preview lease and signal that the browser is active. |
| close | `preview.close()` | Cancel this preview and release its temporary source, including pending allocations. |

Expire abandoned handles and call `close()` on the server even if the browser disappears. Keep grants and session IDs out of logs and caches. See the [proxy implementation](https://github.com/roboflow/inferenceSampleApp/blob/master/preview.js) for routing and cleanup. The sample is loopback-only. Add authentication, per-user authorization and usage limits before exposing a route publicly.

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
