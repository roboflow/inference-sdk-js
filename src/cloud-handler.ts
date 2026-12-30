import { CloudStreamingError, type CloudStreamingClient, type PreviewOptions } from "./cloud-streaming";

export interface HandlerOptions {
  /** Independent random server secret (at least 32 bytes), shared by replicas. */
  sessionSecret: string;
  /** Return the permitted Workflow, camera and optional output, or null to deny. */
  authorize(
    request: Pick<PreviewOptions, "workflow" | "sourceId">,
    context: { ownerId: string },
  ): PreviewOptions | null | Promise<PreviewOptions | null>;
}

export interface PreviewState extends PreviewOptions {
  temporary: boolean;
  jobId?: string;
}

interface Ticket extends PreviewState {
  expires: number;
  deadline: number;
}

const encoder = new TextEncoder();
const actions = ["open", "start", "results", "watch", "hold", "close"] as const;
type Action = (typeof actions)[number];
type Context = { ownerId: string; signal?: AbortSignal };

function reply(status: number, body: object = {}) {
  return { status, headers: { "Cache-Control": "no-store" }, body };
}

function encode(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

/** @internal Only the verified state is ever used to address platform resources. */
export function createHandler(
  { sessionSecret, authorize }: HandlerOptions,
  scope: string,
  restore: (state: PreviewState, key: string) => ReturnType<CloudStreamingClient["createPreview"]>,
) {
  if (typeof sessionSecret !== "string" || sessionSecret.trim().length < 32)
    throw new TypeError("A dedicated random sessionSecret of at least 32 characters is required");
  const key = crypto.subtle.importKey(
    "raw",
    encoder.encode(sessionSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

  return async function handlePreview(input: unknown, { ownerId, signal }: Context) {
    if (typeof ownerId !== "string" || !ownerId.trim()) return reply(401);
    if (!input || typeof input !== "object") return reply(400);
    const { action, sessionId, sessionToken, workflow, sourceId } = input as Record<string, unknown>;
    if (
      typeof sessionId !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(sessionId) ||
      !actions.includes(action as Action)
    )
      return reply(400);

    // Bind the signature to the authenticated principal, API origin and workspace.
    // Separate domains keep idempotency keys independent from ticket signatures.
    const message = (purpose: string, value: string) =>
      encoder.encode(JSON.stringify(["rf-preview-v1", purpose, scope, ownerId, sessionId, value]));
    const sign = async (purpose: string, value: string) =>
      encode(await crypto.subtle.sign("HMAC", await key, message(purpose, value)));
    const now = Date.now();
    let state: Ticket;
    if (action === "open") {
      if (
        sessionToken !== undefined ||
        typeof workflow !== "string" ||
        !workflow.trim() ||
        workflow.length > 512 ||
        (sourceId !== undefined &&
          (typeof sourceId !== "string" || !sourceId.trim() || sourceId.length > 512))
      )
        return reply(400);
      state = { workflow, sourceId, temporary: sourceId === undefined, expires: 0, deadline: now + 3600000 };
    } else {
      if (action === "close" && sessionToken === undefined) return reply(200);
      if (typeof sessionToken !== "string" || sessionToken.length > 8192) return reply(403);
      try {
        const [payload, mac, extra] = sessionToken.split(".");
        if (
          !payload ||
          !mac ||
          extra !== undefined ||
          encode(decode(mac).buffer) !== mac ||
          !(await crypto.subtle.verify("HMAC", await key, decode(mac), message("ticket", payload)))
        )
          return reply(403);
        state = JSON.parse(new TextDecoder().decode(decode(payload)));
      } catch {
        return reply(403);
      }
      // A suspended tab may still release its own resources after the active lease.
      if (now >= (action === "close" ? state.deadline + 300000 : state.expires)) return reply(403);
      if (action !== "close" && (action === "start" ? !!state.jobId : !state.jobId)) return reply(409);
    }

    try {
      // Authenticated owners can always release their signed resources, even after
      // policy changes. Never use request-supplied job IDs or output names.
      if (action !== "close") {
        const request = { workflow: state.workflow, sourceId: state.temporary ? undefined : state.sourceId };
        const allowed = await authorize({ ...request }, { ownerId });
        if (!allowed || allowed.workflow !== request.workflow || allowed.sourceId !== request.sourceId)
          return reply(403);
        const output = allowed.videoOutput?.trim() || undefined;
        if (action !== "open" && state.videoOutput !== output) return reply(403);
        state.videoOutput = output;
        if (signal?.aborted) return reply(499);
      }
      const preview = restore(state, await sign("allocation", ""));
      const allocating = action === "open" || action === "start";
      let releasing = false;
      try {
        const data = await preview[action as Action]();
        if (allocating || action === "hold") {
          state.expires = Math.min(state.deadline, Date.now() + 120000);
          const payload = encode(encoder.encode(JSON.stringify(state)).buffer);
          const sessionToken = payload + "." + (await sign("ticket", payload));
          if (allocating && signal?.aborted) {
            releasing = true;
            await preview.close();
            return reply(499);
          }
          return reply(200, { ...data, sessionToken });
        }
        return reply(200, data);
      } catch (error) {
        if (allocating && !releasing) await preview.close().catch(() => {});
        throw error;
      }
    } catch (error) {
      return reply(error instanceof CloudStreamingError ? error.status : 502);
    }
  };
}
