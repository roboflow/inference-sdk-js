# @roboflow/inference-sdk

Use [Cloud Streaming](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming) to process live cameras in Roboflow Cloud from a JavaScript or TypeScript backend. This package also includes WebRTC tools for self-hosted Inference Servers.

> Hosted Serverless Video Streaming is deprecated. Existing hosted WebRTC calls warn once per client and continue to run. To migrate, select a Cloud Streaming source, start a job and subscribe to its results. Changing a server URL alone does not migrate a session. For stored files, see [Cloud Jobs](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-jobs).

## Installation

```bash
npm install @roboflow/inference-sdk
```

## Cloud Streaming quickstart

Use Node.js 22.7+ with built-in fetch and WebSocket, a [connected camera](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming/connect-a-source), and a published Workflow with an image input named `image`. Keep the workspace API key on your server. Grant the scopes described in the [HTTP quickstart](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming/quickstart#http-api).

```js
import { CloudStreamingClient, followCloudResults } from "@roboflow/inference-sdk";

const client = new CloudStreamingClient({
  apiKey: process.env.ROBOFLOW_API_KEY,
  workspace: process.env.ROBOFLOW_WORKSPACE, // URL slug
  // For EU workspaces set apiBaseUrl to "https://api.roboflow.eu".
});

const { sources } = await client.listCloudVideoSources();
for (const source of sources) console.log(source.id, source.name);
```

Select a source ID from the list. Set `SOURCE_ID`, `WORKFLOW_SLUG` and `REQUEST_ID` in your environment. Use a unique request ID for each start and retain it to retry a lost response with identical inputs. **Previews consume credits and may execute Workflow sinks.** This example follows the job for up to one minute and cancels processing in `finally`.

```js
const { job } = await client.createCloudVideoJob({
  sourceId: process.env.SOURCE_ID,
  idempotencyKey: process.env.REQUEST_ID,
  body: { workflowUrl: process.env.WORKFLOW_SLUG, purpose: "preview" },
});
try {
  await followCloudResults(client, {
    jobId: job.id,
    signal: AbortSignal.timeout(60_000),
    onMessage(message) {
      if (message.type === "result") console.log(message.seq, message.result.outputs);
      if (message.type === "gap") console.warn("Skipped results", message.fromSeq, message.toSeq);
    },
  });
} finally {
  await client.cancelCloudVideoJob({ jobId: job.id });
}
```

For a trained model, replace `workflowUrl` with `modelId`, for example `"hard-hats/3"`. Supply exactly one of `modelId`, `workflowUrl` or `workflowSpecification`. A persistent deployment continues processing after a viewer disconnects. Explicitly cancel it when finished. Retain the job ID so that you can stop it if your application exits unexpectedly.

### Live video and JSON

- `followCloudResults` handles queued jobs, reconnects, replay cursors and successors. Its abort signal disconnects only the feed. Errors from HTTP requests or the message handler propagate to the caller. Handle gaps if your application needs a complete history.
- The default WebSocket transport sends the short-lived, results-only grant in the query string. Avoid logging request URLs. With a header-capable WebSocket library such as `ws`, pass `connect: (url, token) => new WebSocket(url, { headers: { Authorization: "Bearer " + token } })` to send the token in a header.
- To handle transport yourself, call `subscribeCloudVideoJobResults({ jobId })` and inspect `ended` and `retryAfterSeconds` before opening `eventsUrl` or using `pollUrl`. See [Live Results](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming/live-results).
- For live video call `watchCloudVideoJob({ jobId, body: {} })` on a running job. Provide the grant to an authorized WHEP player. Renew it as described in [Consume Results](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming/consume-results). Treat playback URLs and access tokens as credentials.

### API reference

Each method takes one options object. Pass path identifiers and query parameters at the top level, JSON payloads under `body` and an optional AbortSignal under `signal`. Responses preserve the API JSON shape. The client exports `CloudStreamingSchemas` and `CloudStreamingResponse<"getCloudVideoJob">` for TypeScript. Methods use the [public Cloud Streaming API](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming#http-api).

| Task | Methods |
| --- | --- |
| Discover cameras and Workflow inputs | `listCloudVideoSources`, `getCloudWorkflowInterface` |
| Connect a camera by URL | `getCloudPullCapabilities`, `createCloudPullSource`, `getCloudPullSource`, `updateCloudPullSource` |
| Temporary sessions and video preview | `createCloudTemporarySource`, `stopCloudTemporarySource`, `previewCloudVideoSource` |
| Record video | `createCloudSourceRecording`, `listCloudSourceRecordings`, `getCloudSourceRecording`, `cancelCloudSourceRecording` |
| Manage camera groups | `listCloudStreamGroups`, `createCloudStreamGroup`, `getCloudStreamGroup`, `renameCloudStreamGroup`, `deleteCloudStreamGroup`, `addCloudStreamGroupSources`, `removeCloudStreamGroupSources` |
| Run and schedule jobs | `createCloudVideoJob`, `createCloudStreamGroupJob`, `listCloudVideoJobs`, `getCloudVideoJob`, `cancelCloudVideoJob`, `setCloudVideoJobSchedule`, `holdCloudPreviewJob` |
| Get results | `watchCloudVideoJob`, `subscribeCloudVideoJobResults`, `getCloudBatchResults` |

Camera creation by URL, temporary source creation, and single-source and group job creation require an `idempotencyKey`. The client never retries a write automatically. For [multi-camera jobs](https://docs.roboflow.com/deployment/roboflow-cloud/cloud-streaming/multi-camera-quickstart), use a group or send `additionalSourceIds` on a deployment. Each camera consumes credits.

HTTP failures throw `CloudStreamingError` with `status`, `operation`, optional `code` and a `retryAfter` header when provided. Check credentials and scopes for 401/403, verify workspace and resource IDs for 404 and respect the retry interval for 429. Response bodies are excluded from error messages to protect credentials.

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

## Maintaining the Cloud Streaming types

From the repository root, set `SPEC` to the local path of `deployment/.gitbook/assets/cloud-streaming.yaml` in the Roboflow docs repository. Regenerate, review contract changes, and update the client and request tests together.

```bash
npx --yes openapi-typescript@7.10.1 "$SPEC" -o src/cloud-streaming.generated.ts --default-non-nullable false --exclude-deprecated
npm test
npm run build
```

## Resources

- [Roboflow Documentation](https://docs.roboflow.com/)
- [API Authentication Guide](https://docs.roboflow.com/api-reference/authentication)
- [Workflows Documentation](https://docs.roboflow.com/workflows)

## License

See the main repository for license information.
