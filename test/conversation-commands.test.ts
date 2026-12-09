import { describe, expect, it } from "vitest";
import { BackgroundAgents } from "../src/agents/background-agents.js";
import type { BrowserProvider, BrowserTab } from "../src/browser/browser.js";
import { createRegistry } from "../src/capabilities/index.js";
import { conversationCommands } from "../src/conversations/commands.js";
import { InMemoryConversationStore } from "../src/conversations/store.js";
import { Orchestrator } from "../src/engine/orchestrator.js";
import { Scheduler } from "../src/scheduler/scheduler.js";
import { FakeSandboxes } from "./fake-sandbox.js";

describe("/new", () => {
    it("starts a new conversation without the agent, and leaves other messages alone", async () => {
        const started: string[] = [];
        const command = conversationCommands({
            newConversation: async (userId) => void started.push(userId),
            savePoint: async () => {},
            rewind: async () => true,
        });
        expect(command("+393331234567", "/new")).toMatch(/New conversation/);
        expect(command("+393331234567", "/new@conscious_luisbot")).toMatch(/New conversation/);
        expect(command("+393331234567", "/nuova")).toMatch(/New conversation/);
        expect(command("+393331234567", "new")).toBeUndefined();
        expect(command("+393331234567", "/newsletter")).toBeUndefined();
        expect(command("+393331234567", "a new idea")).toBeUndefined();
        expect(started).toEqual(["+393331234567", "+393331234567", "+393331234567"]);
    });

    it("sets the conversation aside, after the answer in progress, and keeps the rest", async () => {
        const store = new InMemoryConversationStore();
        await store.save("me", [{ role: "user", content: "the old talk", timestamp: 1 }]);
        await store.save("you", [{ role: "user", content: "someone else's talk", timestamp: 1 }]);
        const scheduler = new Scheduler(async () => {});
        const orchestrator = new Orchestrator({
            registry: createRegistry(),
            store,
            runtime: { model: {} as never, streamFn: (() => {}) as never },
            budgets: { maxTurnsPerRun: 1, maxToolCallsPerRun: 1, maxBackgroundAgents: 1 },
            timezone: "Europe/Rome",
            scheduler,
            background: new BackgroundAgents(
                async () => "",
                async () => {},
                1,
            ),
        });
        await orchestrator.newConversation("me");
        expect(await store.load("me")).toEqual([]);
        expect(await store.load("you")).toHaveLength(1);
        scheduler.stopAll();
    });
});

const orchestratorWith = (store: InMemoryConversationStore, sandboxes?: FakeSandboxes, browsers?: BrowserProvider) => {
    const scheduler = new Scheduler(async () => {});
    // A job that runs until it is cancelled.
    const background = new BackgroundAgents(
        (_task, signal) =>
            new Promise<string>((_resolve, reject) =>
                signal.addEventListener("abort", () => reject(new Error("cancelled"))),
            ),
        async () => {},
        1,
    );
    const orchestrator = new Orchestrator({
        registry: createRegistry(),
        store,
        runtime: { model: {} as never, streamFn: (() => {}) as never },
        budgets: { maxTurnsPerRun: 1, maxToolCallsPerRun: 1, maxBackgroundAgents: 1 },
        timezone: "Europe/Rome",
        scheduler,
        background,
        sandboxes,
        browsers,
    });
    return { orchestrator, scheduler, background };
};

describe("/savepoint and /rewind", () => {
    it("answer without the agent, and tell the user once the work is done", async () => {
        const told: string[] = [];
        let saved = 0;
        let rewinds = 0;
        let hasSavePoint = false;
        const command = conversationCommands(
            {
                newConversation: async () => {},
                savePoint: async () => {
                    saved++;
                    hasSavePoint = true;
                },
                rewind: async () => {
                    rewinds++;
                    return hasSavePoint;
                },
            },
            async (_userId, text) => void told.push(text),
        );
        expect(command("me", "/rewind")).toMatch(/Rewinding/);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(told.pop()).toMatch(/no save point yet/);
        expect(command("me", "/savepoint@conscious_luisbot")).toMatch(/save point/);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(told.pop()).toMatch(/Save point kept/);
        expect(command("me", "/riavvolgi")).toMatch(/Rewinding/);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(told.pop()).toMatch(/Back at the save point/);
        expect(command("me", "rewind the tape")).toBeUndefined();
        expect([saved, rewinds]).toEqual([1, 2]);
    });

    it("tells the user when it could not do it", async () => {
        const told: string[] = [];
        const command = conversationCommands(
            {
                newConversation: async () => {},
                savePoint: async () => {
                    throw new Error("save points need a computer (E2B)");
                },
                rewind: async () => false,
            },
            async (_userId, text) => void told.push(text),
        );
        command("me", "/salva");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(told).toEqual(["Sorry, I could not keep the save point 😕"]);
    });

    it("keeps memory and agents in a save point on the user's computer", async () => {
        const sandboxes = new FakeSandboxes();
        const { orchestrator, scheduler } = orchestratorWith(new InMemoryConversationStore(), sandboxes);
        await orchestrator.savePoint("me");
        const commands = (await sandboxes.forUser("me")).commands;
        expect(commands).toEqual([
            "mkdir -p memory agents .conscious && tar czf .conscious/save-point.tgz.tmp memory agents && mv .conscious/save-point.tgz.tmp .conscious/save-point.tgz",
        ]);
        scheduler.stopAll();
    });

    it("goes back to the save point with an empty conversation, no background work and an empty browser page, and keeps reminders", async () => {
        const store = new InMemoryConversationStore();
        await store.save("me", [{ role: "user", content: "the rehearsal", timestamp: 1 }]);
        const sandboxes = new FakeSandboxes();
        const visited: string[] = [];
        const tab = { goto: async (url: string) => void visited.push(url) } as unknown as BrowserTab;
        const browsers: BrowserProvider = {
            forUser: async () => ({
                tab: async () => tab,
                liveView: async () => ({ origin: "", headers: {}, password: "" }),
            }),
        };
        const { orchestrator, scheduler, background } = orchestratorWith(store, sandboxes, browsers);
        const task = background.spawn("me", { title: "flights", brief: "find flights" });
        const reminder = scheduler.add({
            userId: "me",
            text: "call mum",
            at: new Date(Date.now() + 3_600_000),
            timezone: "Europe/Rome",
        });
        expect(await orchestrator.rewind("me")).toBe(true);
        expect((await sandboxes.forUser("me")).commands).toEqual([
            "test -f .conscious/save-point.tgz",
            "tar tzf .conscious/save-point.tgz > /dev/null && rm -rf memory agents && tar xzf .conscious/save-point.tgz",
        ]);
        expect(await store.load("me")).toEqual([]);
        expect(background.running("me").map((running) => running.id)).not.toContain(task.id);
        expect(scheduler.list("me").map((kept) => kept.id)).toContain(reminder.id);
        expect(visited).toEqual(["about:blank"]);
        scheduler.stopAll();
    });

    it("changes nothing when there is no save point yet", async () => {
        const store = new InMemoryConversationStore();
        await store.save("me", [{ role: "user", content: "the rehearsal", timestamp: 1 }]);
        const sandboxes = new FakeSandboxes();
        const { orchestrator, scheduler } = orchestratorWith(store, sandboxes);
        const { FakeSandbox } = await import("./fake-sandbox.js");
        sandboxes.sandboxes.set("me", new FakeSandbox(() => ({ exitCode: 1, stdout: "", stderr: "" })));
        expect(await orchestrator.rewind("me")).toBe(false);
        expect(await store.load("me")).toHaveLength(1);
        scheduler.stopAll();
    });
});
