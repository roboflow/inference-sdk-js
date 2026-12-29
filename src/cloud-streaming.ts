import type { components, operations } from "./cloud-streaming.generated";

export type CloudStreamingSchemas = components["schemas"];
type Operation = keyof operations;
type Body<K extends Operation> = NonNullable<operations[K]["requestBody"]>["content"]["application/json"];
type RequestOptions = { signal?: AbortSignal };
export type CloudStreamingResponse<K extends Operation> =
  operations[K]["responses"][200]["content"]["application/json"];

export interface CloudStreamingOptions {
  /** Keep the workspace key on your backend. */
  apiKey: string;
  /** Workspace URL slug. */
  workspace: string;
  /** Roboflow Platform API origin. Defaults to https://api.roboflow.com. */
  apiBaseUrl?: string;
}

export class CloudStreamingError extends Error {
  constructor(
    public readonly status: number,
    public readonly operation: Operation,
    public readonly retryAfter: string | null,
    public readonly code?: string,
  ) {
    // Bodies can contain camera URLs, app parameters and playback credentials.
    super(`Cloud Streaming ${operation} failed (HTTP ${status})`);
    this.name = "CloudStreamingError";
  }
}

function segment(id: string): string {
  if (typeof id !== "string" || !id.trim() || id === "." || id === "..") {
    throw new TypeError("Expected a non-empty Cloud Streaming identifier");
  }
  return encodeURIComponent(id);
}

function requireKey(key: string): string {
  if (!key?.trim()) throw new TypeError("An idempotencyKey is required");
  return key;
}

const sources = "video-sources/v1";
const jobs = "video-jobs/v1";

/** A server-side client for a single workspace. Uses the Platform API. */
export class CloudStreamingClient {
  readonly #apiKey: string;
  readonly #base: string;

  constructor({ apiKey, workspace, apiBaseUrl = "https://api.roboflow.com" }: CloudStreamingOptions) {
    if (!apiKey?.trim()) throw new TypeError("An apiKey is required");
    const url = new URL(apiBaseUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      throw new TypeError("apiBaseUrl must be an HTTPS origin");
    }
    if (typeof window !== "undefined") {
      console.warn("[Roboflow] Keep workspace API keys on your backend. Use a scoped grant for browser playback.");
    }
    this.#apiKey = apiKey;
    this.#base = `${url.origin}/${segment(workspace)}/`;
  }

  private async request<K extends Operation>(
    operation: K,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    { signal, body, query, idempotencyKey }: RequestOptions & {
      body?: Body<K>;
      query?: Record<string, string | boolean | undefined>;
      idempotencyKey?: string;
    },
  ): Promise<CloudStreamingResponse<K>> {
    const url = new URL(this.#base + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#apiKey}` };
    if (idempotencyKey !== undefined) headers["Idempotency-Key"] = idempotencyKey;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    // Callers decide whether to retry and must reuse the same key for a replay.
    const response = await fetch(url, {
      method, signal, headers, redirect: "error", body: JSON.stringify(body),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const code = data?.error?.code ?? data?.code ?? data?.error?.type;
      throw new CloudStreamingError(response.status, operation, response.headers.get("retry-after"),
        typeof code === "string" ? code : undefined);
    }
    return response.json();
  }

  /** List Cloud Streaming sources. */
  listCloudVideoSources(
    { includeTemporary, signal }: RequestOptions & { includeTemporary?: boolean } = {},
  ): Promise<CloudStreamingResponse<"listCloudVideoSources">> {
    return this.request("listCloudVideoSources", "GET", sources, { signal, query: { includeTemporary } });
  }

  /** Inspect a Workflow interface. */
  getCloudWorkflowInterface(
    { workflowUrl, signal }: RequestOptions & { workflowUrl: string },
  ): Promise<CloudStreamingResponse<"getCloudWorkflowInterface">> {
    return this.request("getCloudWorkflowInterface", "GET", `${sources}/workflow-interface`, { signal, query: { workflowUrl } });
  }

  /** Check whether cameras can be added by URL. */
  getCloudPullCapabilities(
    { signal }: RequestOptions = {},
  ): Promise<CloudStreamingResponse<"getCloudPullCapabilities">> {
    return this.request("getCloudPullCapabilities", "GET", `${sources}/pull/capabilities`, { signal });
  }

  /** Add a camera by URL. */
  createCloudPullSource(
    { idempotencyKey, body, signal }: RequestOptions & { idempotencyKey: string; body: Body<"createCloudPullSource"> },
  ): Promise<CloudStreamingResponse<"createCloudPullSource">> {
    return this.request("createCloudPullSource", "POST", `${sources}/pull`, { signal, idempotencyKey: requireKey(idempotencyKey), body });
  }

  /** Get a camera added by URL. */
  getCloudPullSource(
    { sourceId, signal }: RequestOptions & { sourceId: string },
  ): Promise<CloudStreamingResponse<"getCloudPullSource">> {
    return this.request("getCloudPullSource", "GET", `${sources}/${segment(sourceId)}/pull`, { signal });
  }

  /** Edit or retest a camera added by URL. */
  updateCloudPullSource(
    { sourceId, body, signal }: RequestOptions & { sourceId: string; body: Body<"updateCloudPullSource"> },
  ): Promise<CloudStreamingResponse<"updateCloudPullSource">> {
    return this.request("updateCloudPullSource", "PATCH", `${sources}/${segment(sourceId)}/pull`, { signal, body });
  }

  /** Allocate a temporary source. */
  createCloudTemporarySource(
    { idempotencyKey, body, signal }: RequestOptions & { idempotencyKey: string; body?: Body<"createCloudTemporarySource"> },
  ): Promise<CloudStreamingResponse<"createCloudTemporarySource">> {
    return this.request("createCloudTemporarySource", "POST", `${sources}/temporary`, { signal, idempotencyKey: requireKey(idempotencyKey), body });
  }

  /** End a temporary source session. */
  stopCloudTemporarySource(
    { sourceId, signal }: RequestOptions & { sourceId: string },
  ): Promise<CloudStreamingResponse<"stopCloudTemporarySource">> {
    return this.request("stopCloudTemporarySource", "POST", `${sources}/${segment(sourceId)}/stop-session`, { signal });
  }

  /** Preview raw source video. */
  previewCloudVideoSource(
    { sourceId, body, signal }: RequestOptions & { sourceId: string; body?: Body<"previewCloudVideoSource"> },
  ): Promise<CloudStreamingResponse<"previewCloudVideoSource">> {
    return this.request("previewCloudVideoSource", "POST", `${sources}/${segment(sourceId)}/preview`, { signal, body });
  }

  /** Record source video. */
  createCloudSourceRecording(
    { sourceId, body, signal }: RequestOptions & { sourceId: string; body: Body<"createCloudSourceRecording"> },
  ): Promise<CloudStreamingResponse<"createCloudSourceRecording">> {
    return this.request("createCloudSourceRecording", "POST", `${sources}/${segment(sourceId)}/recordings`, { signal, body });
  }

  /** List source recordings. */
  listCloudSourceRecordings(
    { sourceId, signal }: RequestOptions & { sourceId: string },
  ): Promise<CloudStreamingResponse<"listCloudSourceRecordings">> {
    return this.request("listCloudSourceRecordings", "GET", `${sources}/${segment(sourceId)}/recordings`, { signal });
  }

  /** Get a source recording. */
  getCloudSourceRecording(
    { sourceId, recordingId, signal }: RequestOptions & { sourceId: string; recordingId: string },
  ): Promise<CloudStreamingResponse<"getCloudSourceRecording">> {
    return this.request("getCloudSourceRecording", "GET", `${sources}/${segment(sourceId)}/recordings/${segment(recordingId)}`, { signal });
  }

  /** Cancel a source recording. */
  cancelCloudSourceRecording(
    { sourceId, recordingId, signal }: RequestOptions & { sourceId: string; recordingId: string },
  ): Promise<CloudStreamingResponse<"cancelCloudSourceRecording">> {
    return this.request("cancelCloudSourceRecording", "POST", `${sources}/${segment(sourceId)}/recordings/${segment(recordingId)}/cancel`, { signal });
  }

  /** List stream groups. */
  listCloudStreamGroups(
    { signal }: RequestOptions = {},
  ): Promise<CloudStreamingResponse<"listCloudStreamGroups">> {
    return this.request("listCloudStreamGroups", "GET", `${sources}/groups`, { signal });
  }

  /** Create a stream group. */
  createCloudStreamGroup(
    { body, signal }: RequestOptions & { body: Body<"createCloudStreamGroup"> },
  ): Promise<CloudStreamingResponse<"createCloudStreamGroup">> {
    return this.request("createCloudStreamGroup", "POST", `${sources}/groups`, { signal, body });
  }

  /** Get a stream group. */
  getCloudStreamGroup(
    { groupId, signal }: RequestOptions & { groupId: string },
  ): Promise<CloudStreamingResponse<"getCloudStreamGroup">> {
    return this.request("getCloudStreamGroup", "GET", `${sources}/groups/${segment(groupId)}`, { signal });
  }

  /** Rename a stream group. */
  renameCloudStreamGroup(
    { groupId, body, signal }: RequestOptions & { groupId: string; body: Body<"renameCloudStreamGroup"> },
  ): Promise<CloudStreamingResponse<"renameCloudStreamGroup">> {
    return this.request("renameCloudStreamGroup", "PATCH", `${sources}/groups/${segment(groupId)}`, { signal, body });
  }

  /** Delete a stream group. */
  deleteCloudStreamGroup(
    { groupId, signal }: RequestOptions & { groupId: string },
  ): Promise<CloudStreamingResponse<"deleteCloudStreamGroup">> {
    return this.request("deleteCloudStreamGroup", "DELETE", `${sources}/groups/${segment(groupId)}`, { signal });
  }

  /** Add sources to a stream group. */
  addCloudStreamGroupSources(
    { groupId, body, signal }: RequestOptions & { groupId: string; body: Body<"addCloudStreamGroupSources"> },
  ): Promise<CloudStreamingResponse<"addCloudStreamGroupSources">> {
    return this.request("addCloudStreamGroupSources", "POST", `${sources}/groups/${segment(groupId)}/sources`, { signal, body });
  }

  /** Remove sources from a stream group. */
  removeCloudStreamGroupSources(
    { groupId, body, signal }: RequestOptions & { groupId: string; body: Body<"removeCloudStreamGroupSources"> },
  ): Promise<CloudStreamingResponse<"removeCloudStreamGroupSources">> {
    return this.request("removeCloudStreamGroupSources", "POST", `${sources}/groups/${segment(groupId)}/sources/remove`, { signal, body });
  }

  /** Start a Workflow job on a stream group. */
  createCloudStreamGroupJob(
    { groupId, idempotencyKey, body, signal }: RequestOptions & { groupId: string; idempotencyKey: string; body: Body<"createCloudStreamGroupJob"> },
  ): Promise<CloudStreamingResponse<"createCloudStreamGroupJob">> {
    return this.request("createCloudStreamGroupJob", "POST", `${sources}/groups/${segment(groupId)}/jobs`, { signal, idempotencyKey: requireKey(idempotencyKey), body });
  }

  /** Start a Workflow job. */
  createCloudVideoJob(
    { sourceId, idempotencyKey, body, signal }: RequestOptions & { sourceId: string; idempotencyKey: string; body: Body<"createCloudVideoJob"> },
  ): Promise<CloudStreamingResponse<"createCloudVideoJob">> {
    return this.request("createCloudVideoJob", "POST", `${sources}/${segment(sourceId)}/jobs`, { signal, idempotencyKey: requireKey(idempotencyKey), body });
  }

  /** List Workflow jobs. */
  listCloudVideoJobs(
    { activeOnly, signal }: RequestOptions & { activeOnly?: boolean } = {},
  ): Promise<CloudStreamingResponse<"listCloudVideoJobs">> {
    return this.request("listCloudVideoJobs", "GET", jobs, { signal, query: { activeOnly } });
  }

  /** Get a Workflow job. */
  getCloudVideoJob(
    { jobId, signal }: RequestOptions & { jobId: string },
  ): Promise<CloudStreamingResponse<"getCloudVideoJob">> {
    return this.request("getCloudVideoJob", "GET", `${jobs}/${segment(jobId)}`, { signal });
  }

  /** Stop a Workflow job. */
  cancelCloudVideoJob(
    { jobId, signal }: RequestOptions & { jobId: string },
  ): Promise<CloudStreamingResponse<"cancelCloudVideoJob">> {
    return this.request("cancelCloudVideoJob", "POST", `${jobs}/${segment(jobId)}/cancel`, { signal });
  }

  /** Set a Workflow job schedule. */
  setCloudVideoJobSchedule(
    { jobId, body, signal }: RequestOptions & { jobId: string; body: Body<"setCloudVideoJobSchedule"> },
  ): Promise<CloudStreamingResponse<"setCloudVideoJobSchedule">> {
    return this.request("setCloudVideoJobSchedule", "PUT", `${jobs}/${segment(jobId)}/schedule`, { signal, body });
  }

  /** Renew a temporary preview owner lease. */
  holdCloudPreviewJob(
    { jobId, signal }: RequestOptions & { jobId: string },
  ): Promise<CloudStreamingResponse<"holdCloudPreviewJob">> {
    return this.request("holdCloudPreviewJob", "POST", `${jobs}/${segment(jobId)}/hold-preview`, { signal });
  }

  /** Watch annotated Workflow output. */
  watchCloudVideoJob(
    { jobId, body, signal }: RequestOptions & { jobId: string; body: Body<"watchCloudVideoJob"> },
  ): Promise<CloudStreamingResponse<"watchCloudVideoJob">> {
    return this.request("watchCloudVideoJob", "POST", `${jobs}/${segment(jobId)}/watch`, { signal, body });
  }

  /** Subscribe to live results. */
  subscribeCloudVideoJobResults(
    { jobId, signal }: RequestOptions & { jobId: string },
  ): Promise<CloudStreamingResponse<"subscribeCloudVideoJobResults">> {
    return this.request("subscribeCloudVideoJobResults", "POST", `${jobs}/${segment(jobId)}/results/subscribe`, { signal });
  }

  /** Download completed file results. */
  getCloudBatchResults(
    { jobId, signal }: RequestOptions & { jobId: string },
  ): Promise<CloudStreamingResponse<"getCloudBatchResults">> {
    return this.request("getCloudBatchResults", "GET", `${jobs}/${segment(jobId)}/results`, { signal });
  }

}
