import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { userHash } from "./langfuse.js";
import type { RunTrace, Tracer, TraceStart } from "./tracing.js";

/** What happens in a run, the moment it happens, for a screen that shows the agent at work. */
export type LiveEvent =
    | { type: "run_start"; run: string; name: string; user: string; at: number }
    | { type: "turn_end"; run: string; turn: number; cost: number; tokens: number; at: number }
    | { type: "tool_start"; run: string; id: string; tool: string; detail?: string; at: number }
    | {
          type: "tool_end";
          run: string;
          id: string;
          tool: string;
          error: boolean;
          refused?: { label: string; kind: "commit" | "declaration"; why: string };
          at: number;
      }
    | { type: "run_end"; run: string; status: string; at: number };

const PATH = "/live/events";

// Only what is safe on a big screen: where the browser goes and what the agent searches for.
// Never what it types, reads or sends: those carry the user's data.
const detailOf = (tool: string, args: unknown): string | undefined => {
    const params = (args ?? {}) as Record<string, unknown>;
    if (tool === "browser_open_page" && typeof params.url === "string") {
        try {
            const url = new URL(params.url);
            return `${url.hostname}${url.pathname.replace(/\/$/, "")}`;
        } catch {
            return undefined;
        }
    }
    if ((tool === "italy_search_pages" || tool === "web_search_pages") && typeof params.query === "string") {
        return params.query.slice(0, 120);
    }
    if (tool === "browser_read_site_guide" && typeof params.site === "string") return params.site;
    return undefined;
};

const textOf = (result: unknown): string => {
    const content = (result as { content?: { type?: string; text?: string }[] })?.content;
    return Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : String(result ?? "");
};

/** A click the guard refused, from the tool's error: "Not done: "<label>" would act for the user (<why>)". */
export const refusalOf = (text: string): { label: string; kind: "commit" | "declaration"; why: string } | undefined => {
    const match = /Not done: "([^"]*)" would (act for the user|declare something in the user's name) \(([^)]*)\)/.exec(
        text,
    );
    if (!match) return undefined;
    return { label: match[1] ?? "", kind: match[2]?.startsWith("act") ? "commit" : "declaration", why: match[3] ?? "" };
};

const isAssistant = (message: AgentMessage): message is AssistantMessage =>
    (message as { role?: string }).role === "assistant";

/**
 * Every run as a stream of small events, for whoever is watching right now: tool calls with their
 * timing and the guard's refusals, model turns with their cost. Nothing is kept; with nobody
 * watching, events go nowhere.
 */
export class LiveFeed implements Tracer {
    private readonly watchers = new Set<(event: LiveEvent) => void>();
    private runs = 0;

    constructor(private readonly now: () => number = Date.now) {}

    watch(watcher: (event: LiveEvent) => void): () => void {
        this.watchers.add(watcher);
        return () => this.watchers.delete(watcher);
    }

    private emit(event: LiveEvent): void {
        for (const watcher of this.watchers) {
            try {
                watcher(event);
            } catch {
                // One broken screen must never break a run.
            }
        }
    }

    start(start: TraceStart): RunTrace {
        const run = `r${++this.runs}`;
        const tools = new Map<string, string>();
        let turn = 0;
        this.emit({ type: "run_start", run, name: start.name, user: userHash(start.userId), at: this.now() });
        return {
            event: (event: AgentEvent) => {
                if (event.type === "turn_start") turn += 1;
                if (event.type === "message_end" && isAssistant(event.message)) {
                    const usage = event.message.usage;
                    this.emit({
                        type: "turn_end",
                        run,
                        turn,
                        cost: usage?.cost.total ?? 0,
                        tokens:
                            (usage?.input ?? 0) +
                            (usage?.output ?? 0) +
                            (usage?.cacheRead ?? 0) +
                            (usage?.cacheWrite ?? 0),
                        at: this.now(),
                    });
                }
                if (event.type === "tool_execution_start") {
                    tools.set(event.toolCallId, event.toolName);
                    const detail = detailOf(event.toolName, event.args);
                    this.emit({
                        type: "tool_start",
                        run,
                        id: event.toolCallId,
                        tool: event.toolName,
                        ...(detail ? { detail } : {}),
                        at: this.now(),
                    });
                }
                if (event.type === "tool_execution_end") {
                    const refused = event.isError ? refusalOf(textOf(event.result)) : undefined;
                    this.emit({
                        type: "tool_end",
                        run,
                        id: event.toolCallId,
                        tool: tools.get(event.toolCallId) ?? event.toolName,
                        error: event.isError,
                        ...(refused ? { refused } : {}),
                        at: this.now(),
                    });
                    tools.delete(event.toolCallId);
                }
            },
            end: (outcome) => this.emit({ type: "run_end", run, status: outcome.status, at: this.now() }),
        };
    }

    async flush(): Promise<void> {}

    /**
     * `GET /live/events` as Server-Sent Events, for whoever holds the token (`Authorization: Bearer`
     * or `?token=`). True when it answered the request.
     */
    serve(token: string): (request: IncomingMessage, response: ServerResponse) => boolean {
        const expected = Buffer.from(token);
        const allowed = (given: string | undefined): boolean => {
            const candidate = Buffer.from(given ?? "");
            return candidate.length === expected.length && timingSafeEqual(candidate, expected);
        };
        return (request, response) => {
            const url = new URL(request.url ?? "/", "http://localhost");
            if (url.pathname !== PATH) return false;
            const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
            if (request.method !== "GET" || !allowed(bearer ?? url.searchParams.get("token") ?? undefined)) {
                response.writeHead(401, { "cache-control": "no-store" }).end();
                return true;
            }
            response.writeHead(200, {
                "content-type": "text/event-stream",
                "cache-control": "no-store",
                connection: "keep-alive",
                "x-accel-buffering": "no",
            });
            response.write("retry: 1000\n\n");
            const stop = this.watch((event) => response.write(`data: ${JSON.stringify(event)}\n\n`));
            // Proxies close a quiet stream: say something every 20 seconds.
            const ping = setInterval(() => response.write(": ping\n\n"), 20_000);
            request.on("close", () => {
                clearInterval(ping);
                stop();
            });
            return true;
        };
    }
}

/** Both tracers get every run. */
export const bothTracers = (first: Tracer | undefined, second: Tracer | undefined): Tracer | undefined => {
    if (!first || !second) return first ?? second;
    return {
        start: (run) => {
            const a = first.start(run);
            const b = second.start(run);
            return {
                event: (event) => {
                    a.event(event);
                    b.event(event);
                },
                end: (outcome) => {
                    a.end(outcome);
                    b.end(outcome);
                },
            };
        },
        flush: async () => {
            await Promise.all([first.flush(), second.flush()]);
        },
    };
};
