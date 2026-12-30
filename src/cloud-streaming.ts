import { createHandler, type HandlerOptions, type PreviewState } from "./cloud-handler";

/** Workspace credentials belong only on the customer's backend. */
export interface CloudStreamingOptions {
  apiKey: string;
  workspace: string;
  apiBaseUrl?: string;
}

export interface PreviewOptions {
  /** A saved Workflow slug. */
  workflow: string;
  /** Omit to allocate a temporary webcam publisher. */
  sourceId?: string;
  /** Name of the Workflow image output for optional video playback. */
  videoOutput?: string;
}

export interface ResultGrant {
  jobId: string;
  state: string;
  ended: boolean;
  successorJobId?: string;
  retryAfterSeconds?: number;
  executionGeneration?: number;
  eventsUrl?: string;
  pollUrl?: string;
  accessToken?: string;
}

export class CloudStreamingError extends Error {
  constructor(
    public readonly status: number,
    operation: string,
  ) {
    super(`Cloud Streaming ${operation} failed (HTTP ${status})`);
    this.name = "CloudStreamingError";
  }
}

function segment(id: string) {
  if (typeof id !== "string" || !id.trim() || id === "." || id === "..") {
    throw new TypeError("Expected a non-empty Cloud Streaming identifier");
  }
  return encodeURIComponent(id);
}

/** Server helper for an authorized user's single-camera inference preview. */
export class CloudStreamingClient {
  readonly #apiKey: string;
  readonly #base: string;

  constructor({ apiKey, workspace, apiBaseUrl = "https://api.roboflow.com" }: CloudStreamingOptions) {
    if (typeof window !== "undefined") throw new Error("Use CloudStreamingClient only on your server");
    if (!apiKey?.trim()) throw new TypeError("An apiKey is required");
    const url = new URL(apiBaseUrl);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    ) {
      throw new TypeError("apiBaseUrl must be an HTTPS origin");
    }
    this.#apiKey = apiKey;
    this.#base = `${url.origin}/${segment(workspace)}/`;
  }

  /** Stateless adapter for an authenticated backend. Share the secret across replicas. */
  createPreviewHandler(options: HandlerOptions) {
    if (options.sessionSecret === this.#apiKey) throw new TypeError("Use a separate preview secret");
    return createHandler(options, this.#base, (state, key) => this.#preview(state, key));
  }

  /** Keep this handle on the server. Only return the scoped grants to its owner. */
  createPreview(options: PreviewOptions) {
    return this.#preview({ ...options, temporary: options.sourceId === undefined, jobId: undefined });
  }

  #preview(state: PreviewState, key?: string) {
    const { workflow, temporary } = state;
    const videoOutput = state.videoOutput?.trim() || undefined;
    let { sourceId, jobId } = state;
    if (!workflow?.trim()) throw new TypeError("A Workflow slug is required");
    if (sourceId !== undefined) segment(sourceId);
    let closed = false;
    let opening: Promise<{ whipUrl?: string }> | undefined;
    let starting: Promise<{ jobId: string }> | undefined;
    const post = async <T>(operation: string, path: string, body?: object, key?: string): Promise<T> => {
      const headers: Record<string, string> = { Authorization: `Bearer ${this.#apiKey}` };
      if (key) headers["Idempotency-Key"] = key;
      if (body) headers["Content-Type"] = "application/json";
      const cleanup = operation === "cancel" || operation === "release";
      const send = async () => {
        const response = await fetch(this.#base + path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(cleanup ? 4000 : 15000),
        });
        if (cleanup && (response.ok || response.status === 404 || response.status === 410)) {
          return {};
        }
        if (!response.ok) throw new CloudStreamingError(response.status, operation);
        // Headers may arrive before a disconnect interrupts the allocation body.
        return response.json();
      };
      // Replay uncertain allocations with exactly the same body and key.
      for (let attempt = 0; ; attempt++) {
        try {
          return await send();
        } catch (error) {
          if (attempt >= (cleanup ? 2 : key ? 1 : 0)) throw error;
          if (
            error instanceof CloudStreamingError &&
            error.status < 500 &&
            ![408, 429].includes(error.status)
          )
            throw error;
          await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
        }
      }
    };
    const jobPath = () => {
      if (!jobId || closed) throw new Error("Preview is not active");
      return `video-jobs/v1/${segment(jobId)}`;
    };
    const open = async () => {
      if (!temporary) return {};
      const grant = await post<{ sourceId: string; whipUrl: string }>(
        "open",
        "video-sources/v1/temporary",
        { name: "Browser webcam" },
        key ? "webcam:" + key : crypto.randomUUID(),
      );
      sourceId = state.sourceId = grant.sourceId;
      return { whipUrl: grant.whipUrl };
    };
    const start = async () => {
      if (!sourceId) throw new Error("Open the source first");
      const { job } = await post<{ job: { id: string } }>(
        "start",
        `video-sources/v1/${segment(sourceId)}/jobs`,
        {
          purpose: "preview",
          workflowUrl: workflow,
          autoSize: true,
          imageOutput: videoOutput,
        },
        key ? "preview:" + key : crypto.randomUUID(),
      );
      jobId = state.jobId = job.id;
      return { jobId };
    };
    return {
      async open() {
        if (closed) throw new Error("Preview is closed");
        return (opening ??= open());
      },
      async start() {
        if (closed) throw new Error("Preview is closed");
        return (starting ??= start());
      },
      async results(): Promise<ResultGrant> {
        const grant = await post<ResultGrant>("results", jobPath() + "/results/subscribe");
        const { state, ended, retryAfterSeconds, executionGeneration, eventsUrl, pollUrl, accessToken } =
          grant;
        return {
          jobId: grant.jobId,
          successorJobId: grant.successorJobId,
          state,
          ended,
          retryAfterSeconds,
          executionGeneration,
          eventsUrl,
          pollUrl,
          accessToken,
        };
      },
      async watch() {
        const { whepUrl } = await post<{ whepUrl: string }>("watch", jobPath() + "/watch", {
          output: videoOutput,
        });
        return { whepUrl };
      },
      async hold() {
        const path = jobPath();
        if (temporary) {
          const { held } = await post<{ held: boolean }>("hold", path + "/hold-preview");
          if (!held) throw new Error("Preview lease ended");
        }
        return {};
      },
      async close() {
        closed = true;
        // A disconnect can race either allocation. Wait for IDs before cleanup.
        await Promise.allSettled([opening, starting]);
        try {
          if (jobId) {
            await post("cancel", `video-jobs/v1/${segment(jobId)}/cancel`);
            jobId = undefined;
          }
        } finally {
          if (temporary && sourceId) {
            await post("release", `video-sources/v1/${segment(sourceId)}/stop-session`);
            sourceId = undefined;
          }
        }
        return {};
      },
    };
  }
}
