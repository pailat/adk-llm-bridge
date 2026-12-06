import { createHash } from "node:crypto";
import { warn } from "../../utils/log.js";
import {
  EXTERNAL_AGENT_ARTIFACT_MAX_BYTES,
  EXTERNAL_AGENT_ARTIFACT_MAX_IMAGES,
  type ExternalAgentArtifactEvent,
  type ExternalAgentCompletedEvent,
  type ExternalAgentEvent,
  type ExternalAgentMcpServerCalls,
} from "../events.js";
import { asRecord, stringValue } from "./shared.js";

/** Warning code for an image that got no artifact because of a cap. */
export const EXTERNAL_AGENT_ARTIFACT_OMITTED =
  "EXTERNAL_AGENT_ARTIFACT_OMITTED";

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** How deep in a tool result image blocks are looked for. */
const MAX_DEPTH = 6;

/**
 * Per-run evidence of a driver: MCP calls counted per server, and images of
 * tool results moved out into `artifact` events.
 *
 * @remarks
 * One instance per run. {@link process} takes each event the driver is about
 * to emit and returns the events to emit instead; {@link finish} puts the
 * report on the `completed` event. Counting is by call id, so calling
 * `process` again on the same event, or before a driver drops it to honour a
 * `maxToolEvents` cap, never counts twice.
 *
 * @internal
 */
export class McpEvidence {
  readonly #servers = new Map<string, ExternalAgentMcpServerCalls>();
  readonly #counted = new Set<string>();
  readonly #resolved = new Set<string>();
  #images = 0;
  #warned = false;

  /**
   * Counts a tool event and takes the images out of a tool result.
   *
   * @returns The event (a `tool_result` with its images replaced by
   * references), followed by one `artifact` event per image taken.
   */
  process(event: ExternalAgentEvent): ExternalAgentEvent[] {
    if (event.type === "tool_call") {
      this.#count(event, false);
      return [event];
    }
    if (event.type !== "tool_result") return [event];
    this.#count(event, true);
    const artifacts: ExternalAgentArtifactEvent[] = [];
    const mcp = mcpOf(event.metadata);
    const result = this.#rewrite(event.result, 0, (image) => {
      const artifact: ExternalAgentArtifactEvent = {
        type: "artifact",
        kind: "image",
        ...image,
        ...(event.callId ? { toolCallId: event.callId } : {}),
        source: mcp
          ? { server: mcp.server, tool: mcp.tool }
          : { tool: event.name },
        timestamp: Date.now(),
      };
      artifacts.push(artifact);
    });
    return result === event.result
      ? [event]
      : [{ ...event, result }, ...artifacts];
  }

  /** `completed` with the run's MCP counts and artifact count, when any. */
  finish(event: ExternalAgentCompletedEvent): ExternalAgentCompletedEvent {
    if (this.#servers.size === 0 && this.#images === 0) return event;
    return {
      ...event,
      ...(this.#servers.size > 0
        ? {
            mcpToolCalls: Object.fromEntries(
              [...this.#servers].map(([server, calls]) => [
                server,
                { ...calls, tools: { ...calls.tools } },
              ]),
            ),
          }
        : {}),
      ...(this.#images > 0 ? { artifacts: { images: this.#images } } : {}),
    };
  }

  #count(
    event: Extract<ExternalAgentEvent, { type: "tool_call" | "tool_result" }>,
    result: boolean,
  ): void {
    const mcp = mcpOf(event.metadata);
    if (!mcp) return;
    const entry = this.#entry(mcp.server);
    if (!event.callId || !this.#counted.has(event.callId)) {
      if (event.callId) this.#counted.add(event.callId);
      entry.calls++;
      entry.tools[mcp.tool] = (entry.tools[mcp.tool] ?? 0) + 1;
    }
    if (result && failed(event)) {
      if (!event.callId || !this.#resolved.has(event.callId)) {
        if (event.callId) this.#resolved.add(event.callId);
        entry.errors++;
      }
    }
  }

  #entry(server: string): ExternalAgentMcpServerCalls {
    let entry = this.#servers.get(server);
    if (!entry) {
      entry = { calls: 0, errors: 0, tools: Object.create(null) };
      this.#servers.set(server, entry);
    }
    return entry;
  }

  /** `value` with each image block replaced; the same object when none was. */
  #rewrite(
    value: unknown,
    depth: number,
    emit: (image: ArtifactFields) => void,
  ): unknown {
    if (depth > MAX_DEPTH || value === null || typeof value !== "object") {
      return value;
    }
    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      value.forEach((item, index) => {
        const next = this.#rewrite(item, depth + 1, emit);
        if (next !== item) {
          copy ??= [...value];
          copy[index] = next;
        }
      });
      return copy ?? value;
    }
    const record = value as Record<string, unknown>;
    if (record.type === "image") {
      const replaced = this.#image(record, emit);
      if (replaced) return replaced;
    }
    let copy: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(record)) {
      const next = this.#rewrite(item, depth + 1, emit);
      if (next !== item) {
        copy ??= { ...record };
        copy[key] = next;
      }
    }
    return copy ?? value;
  }

  /** The reference for an image block, or `undefined` to leave it as is. */
  #image(
    block: Record<string, unknown>,
    emit: (image: ArtifactFields) => void,
  ): Record<string, unknown> | undefined {
    const source = asRecord(block.source);
    const base64Source = source.type === "base64";
    const mimeRaw = base64Source ? source.media_type : block.mimeType;
    const dataRaw = base64Source ? source.data : block.data;
    if (typeof mimeRaw !== "string" || typeof dataRaw !== "string") {
      return undefined;
    }
    const mimeType = mimeRaw.trim().toLowerCase();
    if (!IMAGE_MIME_TYPES.has(mimeType)) return undefined;
    const data = dataRaw.replace(/\s+/g, "");
    if (data.length === 0 || data.length % 4 !== 0) return undefined;
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    const bytes = (data.length / 4) * 3 - padding;
    if (bytes > EXTERNAL_AGENT_ARTIFACT_MAX_BYTES) {
      this.#warnOmitted(`an image of ${bytes} bytes is over the size cap`);
      return { type: "image", mimeType, bytes, omitted: "size" };
    }
    if (!BASE64.test(data)) return undefined;
    if (this.#images >= EXTERNAL_AGENT_ARTIFACT_MAX_IMAGES) {
      this.#warnOmitted("the run is past the image count cap");
      return { type: "image", mimeType, bytes, omitted: "count" };
    }
    this.#images++;
    const sha256 = createHash("sha256")
      .update(Buffer.from(data, "base64"))
      .digest("hex");
    emit({ mimeType, data, bytes, sha256 });
    return { type: "image", artifact: sha256, mimeType, bytes };
  }

  #warnOmitted(reason: string): void {
    if (this.#warned) return;
    this.#warned = true;
    warn(
      EXTERNAL_AGENT_ARTIFACT_OMITTED,
      `A tool result image got no artifact: ${reason} (at most ${EXTERNAL_AGENT_ARTIFACT_MAX_IMAGES} images of ${EXTERNAL_AGENT_ARTIFACT_MAX_BYTES} bytes per run). Its reference in the result says "omitted". Further omissions in this run are not logged.`,
    );
  }
}

type ArtifactFields = Pick<
  ExternalAgentArtifactEvent,
  "mimeType" | "data" | "bytes" | "sha256"
>;

function mcpOf(
  metadata: Record<string, unknown> | undefined,
): { server: string; tool: string } | undefined {
  const mcp = asRecord(metadata?.mcp);
  const server = stringValue(mcp.server);
  const tool = stringValue(mcp.tool);
  return server !== undefined && tool !== undefined
    ? { server, tool }
    : undefined;
}

function failed(event: { error?: string; metadata?: Record<string, unknown> }) {
  return event.error !== undefined || event.metadata?.status === "failed";
}
