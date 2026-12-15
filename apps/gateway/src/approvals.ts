import type {
  DurableObjectNamespace,
  DurableObjectState,
  Queue,
} from "@cloudflare/workers-types";
import { canonicalJson, sha256Hex } from "@toolyard/core";
import { LIMITS } from "@toolyard/db";
import { type Envelope, type Keyring, vault } from "@toolyard/vault";
import { keyedArgumentsHash } from "./arguments";
import { boundedBody } from "./body";
import type { GatewayEvent } from "./events";

export type ApprovalStatus =
  "pending" | "approved" | "denied" | "expired" | "consumed";
export interface ApprovalInput {
  agentId: string;
  serverId: string;
  tool: string;
  /** The name the agent called, so approval and call events name a tool alike. */
  exposed: string;
  fingerprint: string;
  args: Record<string, unknown>;
  operationId: string;
}
interface ApprovalRecord extends Omit<ApprovalInput, "args"> {
  id: string;
  argsHash: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  sealed?: Envelope;
}
export interface ApprovalView extends Omit<ApprovalRecord, "sealed"> {
  args?: Record<string, unknown>;
}
export interface ApprovalRuntime {
  keyring: Keyring;
  ttlMs?: number;
  events?: Queue<GatewayEvent>;
  retentionMs?: number;
}
/** How long a decided or expired approval stays after its expiry, with its events. */
export const APPROVAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const indexKey = (record: ApprovalRecord) =>
  `status:${record.status}:${record.createdAt.toString().padStart(16, "0")}:${record.id}`;
const STATUSES: readonly string[] = [
  "pending",
  "approved",
  "denied",
  "expired",
  "consumed",
] satisfies ApprovalStatus[];
const RECORD = "approval:";
const HEX = /^[a-f0-9]{64}$/;
const identifier = (text: unknown) =>
  typeof text === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(text);

/** One workspace object, with atomic state transitions and a durable event trail.
 * This object has no public route: the gateway authenticates agents and admins.
 */
export class ApprovalDO {
  constructor(
    protected readonly ctx: DurableObjectState,
    protected readonly env: unknown,
  ) {}
  protected runtime(): ApprovalRuntime {
    throw new Error("Approval composition required");
  }
  private workspace() {
    const name = this.ctx.id.name;
    if (!name || !identifier(name)) throw new Error("Named workspace required");
    return name;
  }
  private aad(record: Pick<ApprovalRecord, "serverId" | "id">) {
    return {
      workspaceId: this.workspace(),
      serverId: record.serverId,
      field: `approval_${record.id}`,
    };
  }
  private async transition(
    id: string,
    action: "read" | "approved" | "denied" | "consume",
  ) {
    return this.ctx.storage.transaction(async (tx) => {
      const key = RECORD + id;
      const record = await tx.get<ApprovalRecord>(key);
      if (!record) return undefined;
      const before = record.status;
      if (
        ["pending", "approved"].includes(before) &&
        record.expiresAt <= Date.now()
      )
        record.status = "expired";
      else if (
        before === "pending" &&
        (action === "approved" || action === "denied")
      ) {
        record.status = action;
        record.decidedAt = Date.now();
      } else if (before === "approved" && action === "consume")
        record.status = "consumed";
      if (before !== record.status) {
        await tx.delete(indexKey({ ...record, status: before }));
        await tx.put(indexKey(record), record.id);
        if (before === "pending") {
          for (const counter of [
            "pending-count",
            `pending-count:${record.agentId}`,
          ]) {
            const left = ((await tx.get<number>(counter)) ?? 0) - 1;
            if (left > 0) await tx.put(counter, left);
            else await tx.delete(counter);
          }
        }
        if (["denied", "expired", "consumed"].includes(record.status))
          delete record.sealed;
        await tx.put(key, record);
        await tx.put(
          `outbox:${record.id}:${record.status}`,
          this.event(record),
        );
        const alarm = await tx.getAlarm();
        if (alarm === null || alarm > Date.now() + 1000)
          await tx.setAlarm(Date.now() + 1000);
        await tx.put(
          `event:${Date.now().toString().padStart(16, "0")}:${crypto.randomUUID()}`,
          {
            approvalId: id,
            agentId: record.agentId,
            serverId: record.serverId,
            tool: record.tool,
            argsHash: record.argsHash,
            status: record.status,
            at: Date.now(),
          },
        );
      }
      // A claim returns a separate flag; a second caller must never mistake an
      // already consumed record for its own successful claim.
      this.ctx.waitUntil(this.flush());
      return {
        record,
        claimed:
          action === "consume" &&
          before === "approved" &&
          record.status === "consumed",
      };
    });
  }
  private async view(
    record: ApprovalRecord,
    includeArgs: boolean,
  ): Promise<ApprovalView> {
    const { sealed, ...view } = record;
    if (includeArgs && sealed) {
      const plaintext = await vault(this.runtime().keyring).open(
        this.aad(record),
        sealed,
      );
      return { ...view, args: JSON.parse(new TextDecoder().decode(plaintext)) };
    }
    return view;
  }
  private event(record: ApprovalRecord): GatewayEvent {
    return {
      workspaceId: this.workspace(),
      event: {
        id: `approval-${record.id}:${record.status}`,
        at: record.status === "pending" ? record.createdAt : Date.now(),
        kind: "approval",
        agentId: record.agentId,
        tool: record.exposed,
        argsHash: record.argsHash,
        status: record.status,
        approvalId: record.id,
      },
    };
  }
  private async flush() {
    const queue = this.runtime().events;
    if (!queue) return;
    const rows = await this.ctx.storage.list<GatewayEvent>({
      prefix: "outbox:",
      limit: 100,
    });
    for (const [key, event] of rows) {
      try {
        await queue.send(event);
        await this.ctx.storage.delete(key);
      } catch {
        break;
      }
    }
    if ((await this.ctx.storage.list({ prefix: "outbox:", limit: 1 })).size)
      await this.ctx.storage.setAlarm(Date.now() + 5000);
  }
  async alarm(): Promise<void> {
    await this.flush();
    const now = Date.now();
    const dueGc = await this.ctx.storage.list<string>({
      prefix: "gc:",
      end: `gc:${(now + 1).toString().padStart(16, "0")}`,
      limit: 100,
    });
    for (const [key, id] of dueGc) {
      await this.transition(id, "read");
      await this.ctx.storage.transaction(async (tx) => {
        const record = await tx.get<ApprovalRecord>(RECORD + id);
        if (record) {
          await tx.delete([
            RECORD + id,
            indexKey(record),
            ...STATUSES.map((status) => `outbox:${id}:${status}`),
          ]);
        }
        await tx.delete(key);
      });
    }
    const oldEvents = await this.ctx.storage.list({
      prefix: "event:",
      end: `event:${(now - (this.runtime().retentionMs ?? APPROVAL_RETENTION_MS)).toString().padStart(16, "0")}`,
      limit: 100,
    });
    await this.ctx.storage.delete([...oldEvents.keys()]);
    // No full-table scan. Each scheduled expiry is indexed by its timestamp.
    const due = await this.ctx.storage.list<string>({
      prefix: "expiry:",
      end: `expiry:${(Date.now() + 1).toString().padStart(16, "0")}`,
      limit: 100,
    });
    for (const [key, id] of due) {
      await this.transition(id, "read");
      await this.ctx.storage.delete(key);
    }
    // Keep draining bounded batches, including retention after the last expiry.
    const nextExpiry = await this.ctx.storage.list({
      prefix: "expiry:",
      limit: 1,
    });
    const nextGc = await this.ctx.storage.list({ prefix: "gc:", limit: 1 });
    const times = [...nextExpiry.keys(), ...nextGc.keys()].map((key) =>
      Number(key.split(":")[1]),
    );
    const nextEvent = await this.ctx.storage.list({
      prefix: "event:",
      limit: 1,
    });
    for (const key of nextEvent.keys())
      times.push(
        Number(key.split(":")[1]) +
          (this.runtime().retentionMs ?? APPROVAL_RETENTION_MS) +
          1,
      );
    if (times.length)
      await this.ctx.storage.setAlarm(
        Math.max(Date.now() + 1, Math.min(...times)),
      );
    await this.flush();
  }
  async fetch(request: Request): Promise<Response> {
    try {
      this.ctx.waitUntil(this.flush());
      this.workspace();
      const url = new URL(request.url);
      if (url.pathname === "/request" && request.method === "POST") {
        const input = JSON.parse(
          await boundedBody(request, 70_000),
        ) as ApprovalInput;
        if (
          !identifier(input.agentId) ||
          !identifier(input.serverId) ||
          typeof input.tool !== "string" ||
          input.tool.length > 1024 ||
          typeof input.exposed !== "string" ||
          !/^[a-zA-Z0-9_-]{1,64}$/.test(input.exposed) ||
          !HEX.test(input.fingerprint) ||
          typeof input.operationId !== "string" ||
          !/^[a-zA-Z0-9_-]{0,128}$/.test(input.operationId) ||
          !input.args ||
          typeof input.args !== "object" ||
          Array.isArray(input.args)
        )
          return Response.json({ error: "invalid_approval" }, { status: 400 });
        const argsHash = await keyedArgumentsHash(
          this.runtime().keyring,
          this.workspace(),
          input.args,
        );
        const id = sha256Hex(
          canonicalJson([
            input.agentId,
            input.serverId,
            input.tool,
            input.fingerprint,
            argsHash,
            input.operationId,
          ]),
        );
        const key = RECORD + id;
        const createdAt = Date.now();
        const record: ApprovalRecord = {
          id,
          agentId: input.agentId,
          serverId: input.serverId,
          tool: input.tool,
          exposed: input.exposed,
          fingerprint: input.fingerprint,
          operationId: input.operationId,
          argsHash,
          status: "pending",
          createdAt,
          expiresAt: createdAt + (this.runtime().ttlMs ?? 600_000),
          sealed: await vault(this.runtime().keyring).seal(
            this.aad({ id, serverId: input.serverId }),
            new TextEncoder().encode(canonicalJson(input.args)),
          ),
        };
        const admitted = await this.ctx.storage.transaction(async (tx) => {
          if (await tx.get(key)) return true;
          const total = (await tx.get<number>("pending-count")) ?? 0;
          const agentTotal =
            (await tx.get<number>(`pending-count:${input.agentId}`)) ?? 0;
          if (
            total >= LIMITS.pendingApprovalsPerWorkspace ||
            agentTotal >= LIMITS.pendingApprovalsPerAgent
          )
            return false;
          await tx.put("pending-count", total + 1);
          await tx.put(`pending-count:${input.agentId}`, agentTotal + 1);
          await tx.put(indexKey(record), id);
          await tx.put(
            `gc:${(record.expiresAt + (this.runtime().retentionMs ?? APPROVAL_RETENTION_MS)).toString().padStart(16, "0")}:${id}`,
            id,
          );
          await tx.put(key, record);
          await tx.put(`outbox:${record.id}:pending`, this.event(record));
          await tx.put(
            `expiry:${record.expiresAt.toString().padStart(16, "0")}:${id}`,
            id,
          );
          await tx.put(
            `event:${createdAt.toString().padStart(16, "0")}:${crypto.randomUUID()}`,
            {
              approvalId: id,
              agentId: input.agentId,
              serverId: input.serverId,
              tool: input.tool,
              argsHash,
              status: "pending",
              at: createdAt,
            },
          );
          const alarm = await tx.getAlarm();
          if (alarm === null || alarm > record.expiresAt)
            await tx.setAlarm(record.expiresAt);
          return true;
        });
        if (!admitted)
          return Response.json(
            { error: "pending_approval_limit" },
            { status: 429, headers: { "Cache-Control": "no-store" } },
          );
        const current = await this.transition(id, "read");
        if (!current) throw new Error("Missing approval");
        return Response.json(await this.view(current.record, false));
      }
      if (url.pathname === "/" && request.method === "GET") {
        const after = url.searchParams.get("after") ?? "";
        if (after && !HEX.test(after))
          return Response.json({ error: "invalid_cursor" }, { status: 400 });
        const status = url.searchParams.get("status") ?? "pending";
        if (!STATUSES.includes(status))
          return Response.json({ error: "invalid_status" }, { status: 400 });
        const cursor = after
          ? await this.ctx.storage.get<ApprovalRecord>(RECORD + after)
          : undefined;
        if (after && !cursor)
          return Response.json({ error: "invalid_cursor" }, { status: 400 });
        const records = await this.ctx.storage.list<string>({
          prefix: `status:${status}:`,
          reverse: true,
          // By creation time, so a decision between pages doesn't break paging.
          ...(cursor
            ? {
                end: indexKey({ ...cursor, status: status as ApprovalStatus }),
              }
            : {}),
          limit: 100,
        });
        const views: ApprovalView[] = [];
        for (const id of records.values()) {
          const current = await this.transition(id, "read");
          if (current?.record.status === status)
            views.push(await this.view(current.record, true));
        }
        return Response.json(
          {
            approvals: views,
            next: records.size === 100 ? [...records.values()].at(-1) : null,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      if (url.pathname === "/events" && request.method === "GET") {
        const after = url.searchParams.get("after");
        if (after && !/^event:[0-9]{16}:[a-f0-9-]{36}$/.test(after))
          return Response.json({ error: "invalid_cursor" }, { status: 400 });
        const records = await this.ctx.storage.list({
          prefix: "event:",
          ...(after ? { startAfter: after } : {}),
          limit: 100,
        });
        return Response.json({
          events: [...records].map(([id, event]) => ({ id, event })),
          next: records.size === 100 ? [...records.keys()].at(-1) : null,
        });
      }
      const match = /^\/([a-f0-9]{64})(?:\/(approved|denied|consume))?$/.exec(
        url.pathname,
      );
      if (!match) return Response.json({ error: "not_found" }, { status: 404 });
      const id = match[1] as string;
      const action = match[2];
      if (
        (!action && request.method !== "GET") ||
        (action && request.method !== "POST")
      )
        return Response.json({ error: "method_not_allowed" }, { status: 405 });
      const result = await this.transition(
        id,
        (action as "approved" | "denied" | "consume" | undefined) ?? "read",
      );
      if (!result)
        return Response.json({ error: "not_found" }, { status: 404 });
      const record = await this.view(result.record, false);
      if (action === "consume")
        return Response.json({ ...record, claimed: result.claimed });
      if (
        (action === "approved" || action === "denied") &&
        result.record.status !== action
      )
        return Response.json(
          { ...record, error: "decision_conflict" },
          { status: 409 },
        );
      return Response.json(record);
    } catch {
      return Response.json({ error: "approval_unavailable" }, { status: 503 });
    }
  }
}

export async function approvalRequest(
  namespace: DurableObjectNamespace,
  workspace: string,
  path: string,
  body?: unknown,
) {
  const stub = namespace.get(namespace.idFromName(workspace));
  const response = await stub.fetch(`https://approval.internal${path}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const headers = new Headers(Object.fromEntries(response.headers));
  headers.set("Cache-Control", "no-store");
  return new Response(response.body as unknown as BodyInit, {
    status: response.status,
    headers,
  });
}
/** Too many undecided requests. Safe to tell the agent: it names no other agent. */
export class PendingApprovalLimitError extends Error {}
/** Pending results reveal only an opaque ID and state. They never echo arguments.
 * `beforeConsume` runs after the hold and throws to keep an approval unspent.
 */
export async function requireApproval(
  namespace: DurableObjectNamespace,
  workspace: string,
  input: ApprovalInput,
  signal: AbortSignal,
  holdMs = 25_000,
  beforeConsume: () => Promise<void> = async () => {},
  onClaim?: (id: string) => void,
) {
  const read = async (path: string, body?: unknown) => {
    const response = await approvalRequest(namespace, workspace, path, body);
    if (response.status === 429) throw new PendingApprovalLimitError();
    if (!response.ok) throw new Error("Approval unavailable");
    return (await response.json()) as ApprovalView & { claimed?: boolean };
  };
  let record = await read("/request", input);
  const until = Date.now() + Math.max(0, Math.min(25_000, holdMs));
  while (record.status === "pending" && Date.now() < until && !signal.aborted) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(250, until - Date.now()));
      signal.addEventListener("abort", done, { once: true });
    });
    if (!signal.aborted) record = await read(`/${record.id}`);
  }
  signal.throwIfAborted();
  if (record.status === "approved") {
    await beforeConsume();
    signal.throwIfAborted();
    const claim = await read(`/${record.id}/consume`, {});
    if (claim.claimed) {
      onClaim?.(record.id);
      return undefined;
    }
    record = claim;
  }
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Approval ${record.status}. ${record.status === "pending" ? "An owner must decide; retry the identical call after approval." : "This operation cannot execute."}`,
      },
    ],
    structuredContent: {
      approval: {
        id: record.id,
        status: record.status,
        expiresAt: record.expiresAt,
      },
    },
  };
}
