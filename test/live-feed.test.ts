import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { BackgroundAgents } from "../src/agents/background-agents.js";
import { createRegistry } from "../src/capabilities/index.js";
import { InMemoryConversationStore } from "../src/conversations/store.js";
import type { ModelRuntime } from "../src/engine/models.js";
import { Orchestrator } from "../src/engine/orchestrator.js";
import { type LiveEvent, LiveFeed, refusalOf } from "../src/observability/live-feed.js";
import { Scheduler } from "../src/scheduler/scheduler.js";

const TOKEN = "a-long-enough-token-for-the-feed-0123";

const orchestratorWith = (feed: LiveFeed) => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime: ModelRuntime = {
        model: faux.getModel(),
        streamFn: (model, context, options) => models.streamSimple(model, context, options),
    };
    const scheduler = new Scheduler(async () => {});
    const orchestrator = new Orchestrator({
        registry: createRegistry(),
        store: new InMemoryConversationStore(),
        runtime,
        budgets: { maxTurnsPerRun: 10, maxToolCallsPerRun: 10, maxBackgroundAgents: 1 },
        timezone: "Europe/Rome",
        scheduler,
        background: new BackgroundAgents(
            async () => "",
            async () => {},
            1,
        ),
        tracer: feed,
    });
    return { faux, orchestrator, scheduler };
};

describe("the live feed", () => {
    it("streams a run as it happens: its turns, its tool calls, how it ended", async () => {
        const feed = new LiveFeed();
        const { faux, orchestrator, scheduler } = orchestratorWith(feed);
        faux.setResponses([
            fauxAssistantMessage(fauxToolCall("reminders_list_reminders", {}), { stopReason: "toolUse" }),
            fauxAssistantMessage(fauxToolCall("chat_send_message", { text: "No reminders." }), {
                stopReason: "toolUse",
            }),
            fauxAssistantMessage([]),
        ]);
        const events: LiveEvent[] = [];
        feed.watch((event) => events.push(event));
        await orchestrator.send("+393****4567", "any reminders?", { say: async () => {} });
        expect(events.map((event) => ("tool" in event ? `${event.type} ${event.tool}` : event.type))).toEqual([
            "run_start",
            "turn_end",
            "tool_start reminders_list_reminders",
            "tool_end reminders_list_reminders",
            "turn_end",
            "tool_start chat_send_message",
            "tool_end chat_send_message",
            "turn_end",
            "run_end",
        ]);
        // The user is a hash, and what the agent wrote to them is not in the feed.
        expect(JSON.stringify(events)).not.toContain("4567");
        expect(JSON.stringify(events)).not.toContain("No reminders");
        scheduler.stopAll();
    });

    it("says which click the guard refused, and why", () => {
        expect(
            refusalOf(
                'Not done: "Salva Appuntamento" would act for the user (its label says "salva appuntamento"). That needs their explicit yes.',
            ),
        ).toEqual({ label: "Salva Appuntamento", kind: "commit", why: 'its label says "salva appuntamento"' });
        expect(
            refusalOf(
                `Not done: "No" would declare something in the user's name (it answers "Ha Figli Minori"). That choice is theirs alone.`,
            ),
        ).toEqual({ label: "No", kind: "declaration", why: 'it answers "Ha Figli Minori"' });
        expect(refusalOf("Timeout 30000ms exceeded")).toBeUndefined();
    });

    it("serves the stream only to whoever holds the token", async () => {
        const feed = new LiveFeed(() => 1);
        const serve = feed.serve(TOKEN);
        const server = createServer((request, response) => {
            if (!serve(request, response)) response.writeHead(404).end();
        });
        await new Promise<void>((resolve) => server.listen(0, resolve));
        const base = `http://localhost:${(server.address() as AddressInfo).port}`;
        expect((await fetch(`${base}/live/events`)).status).toBe(401);
        expect((await fetch(`${base}/live/events?token=wrong`)).status).toBe(401);
        expect((await fetch(`${base}/elsewhere`)).status).toBe(404);

        const response = await fetch(`${base}/live/events`, { headers: { authorization: `Bearer ${TOKEN}` } });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("text/event-stream");
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        await reader.read(); // "retry: …"
        const run = feed.start({ name: "message", userId: "me", input: "hi", model: "m" });
        run.event({
            type: "tool_execution_start",
            toolCallId: "t1",
            toolName: "browser_open_page",
            args: { url: "https://passaportonline.poliziadistato.it/cittadino/n/sc/loginCittadino?state=secret" },
        } as never);
        const chunk = new TextDecoder().decode((await reader.read()).value);
        expect(chunk).toContain('"run_start"');
        let all = chunk;
        while (!all.includes("tool_start")) all += new TextDecoder().decode((await reader.read()).value);
        expect(all).toContain('"detail":"passaportonline.poliziadistato.it/cittadino/n/sc/loginCittadino"');
        expect(all).not.toContain("secret");
        await reader.cancel();
        server.close();
    });
});
