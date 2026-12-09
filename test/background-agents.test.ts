import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BackgroundAgents } from "../src/agents/background-agents.js";

describe("BackgroundAgents", () => {
    it("lets a task message the user, keeps its notes, and reports it to the orchestrator once", async () => {
        const sent: string[] = [];
        const agents: BackgroundAgents = new BackgroundAgents(
            async (task) => {
                await agents.tellUser(task.id, `found: ${task.title}`);
                return "Dr Rossi, Via Torino; the other two had no slot this month.";
            },
            async (_userId, text) => {
                sent.push(text);
            },
            2,
        );
        agents.spawn("u1", { title: "Find a dentist", brief: "near Milan centre" });
        await vi.waitFor(() => expect(agents.running("u1")).toHaveLength(0));
        // Only what it sent reaches the user; its notes are for the orchestrator.
        expect(sent).toEqual(["found: Find a dentist"]);
        expect(agents.takeUnreported("u1")).toEqual([
            expect.objectContaining({
                status: "done",
                updates: ["found: Find a dentist"],
                result: expect.stringContaining("Dr Rossi"),
            }),
        ]);
        expect(agents.takeUnreported("u1")).toHaveLength(0);
    });

    it("asks the user a choice and waits for the answer the chat passes on, without counting it", async () => {
        const sent: string[] = [];
        let answer: string | undefined;
        const agents: BackgroundAgents = new BackgroundAgents(
            async (task) => {
                answer = await agents.ask(task.id, "Which one?\n1. 14 Dec 09:00\n2. 15 Dec 10:00", Date.now() + 5_000);
                return "";
            },
            async (_userId, text) => {
                sent.push(text);
            },
            1,
        );
        const task = agents.spawn("u1", { title: "Book", brief: "passport" });
        await vi.waitFor(() => expect(task.asking).toContain("Which one?"));
        // The chat sees the question, and passes the user's reply on.
        expect(agents.message("u1", task.id, "the second")).toBe(true);
        await vi.waitFor(() => expect(task.status).toBe("done"));
        expect(answer).toBe("the second");
        expect(task.asking).toBeUndefined();
        expect(sent).toEqual([expect.stringContaining("Which one?")]);
        expect(task.updates).toEqual([]);
    });

    it("forgets a user's tasks, running or finished, and only theirs", async () => {
        const agents = new BackgroundAgents(
            (task, signal) =>
                task.title === "quick"
                    ? Promise.resolve("ok")
                    : new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("x")))),
            async () => {},
            3,
        );
        agents.spawn("u1", { title: "quick", brief: "b" });
        const slow = agents.spawn("u1", { title: "slow", brief: "b" });
        agents.spawn("u2", { title: "slow", brief: "b" });
        await vi.waitFor(() => expect(agents.list("u1").filter((task) => task.status === "done")).toHaveLength(1));
        agents.forget("u1");
        expect(agents.list("u1")).toEqual([]);
        expect(agents.takeUnreported("u1")).toEqual([]);
        expect(slow.status).toBe("cancelled");
        expect(agents.running("u2")).toHaveLength(1);
    });

    it("lets one job send only a few messages", async () => {
        const refused: string[] = [];
        const agents: BackgroundAgents = new BackgroundAgents(
            async (task) => {
                for (const update of ["one", "two", "three", "four", "five"]) {
                    await agents.tellUser(task.id, update).catch((error: Error) => refused.push(error.message));
                }
                return "";
            },
            async () => {},
            1,
        );
        const task = agents.spawn("u1", { title: "a", brief: "b" });
        await vi.waitFor(() => expect(task.status).toBe("done"));
        expect(task.updates).toEqual(["one", "two", "three", "four"]);
        expect(refused).toEqual([expect.stringContaining("already sent 4 messages")]);
    });

    it("caps running tasks per user and lets only the owner cancel", async () => {
        const agents = new BackgroundAgents(
            (_task, signal) =>
                new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("x")))),
            async () => {},
            1,
        );
        const task = agents.spawn("u1", { title: "a", brief: "b" });
        expect(() => agents.spawn("u1", { title: "c", brief: "d" })).toThrow();
        expect(agents.cancel("u2", task.id)).toBe(false);
        expect(agents.cancel("u1", task.id)).toBe(true);
        expect(agents.running("u1")).toHaveLength(0);
    });

    it("stops a task that runs past its effort's time and tells the user", async () => {
        vi.useFakeTimers();
        try {
            const sent: string[] = [];
            const agents = new BackgroundAgents(
                (_task, signal) =>
                    new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
                async (_userId, text) => {
                    sent.push(text);
                },
                1,
            );
            agents.spawn("u1", { title: "Plan the trip", brief: "b", effort: "quick" });
            await vi.advanceTimersByTimeAsync(12 * 60_000);
            expect(agents.running("u1")).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(2 * 60_000);
            expect(sent).toEqual(['I couldn\'t finish "Plan the trip": it ran out of time']);
        } finally {
            vi.useRealTimers();
        }
    });

    it("starts an interrupted task over after a restart, once", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "background-")), "background.json");
        const never = () => new Promise<string>(() => {});
        const first = new BackgroundAgents(never, async () => {}, 2, file);
        const task = first.spawn("u1", { title: "Find a ticket", brief: "Lisbon" });
        first.message("u1", task.id, "only mornings");

        const briefs: string[] = [];
        const sent: string[] = [];
        const second: BackgroundAgents = new BackgroundAgents(
            async (resumed) => {
                briefs.push(`${resumed.brief} / ${resumed.messages.join()} / ${resumed.restarts}`);
                await second.tellUser(resumed.id, "TAP, 7:05");
                return "";
            },
            async (_userId, text) => {
                sent.push(text);
            },
            2,
            file,
        );
        second.resume();
        await vi.waitFor(() => expect(sent).toEqual(["TAP, 7:05"]));
        expect(briefs).toEqual(["Lisbon / only mornings / 1"]);

        const again = new BackgroundAgents(never, async () => {}, 2, file);
        const interrupted = again.spawn("u1", { title: "Plan", brief: "b" });
        const third = new BackgroundAgents(never, async () => {}, 2, file);
        third.resume();
        const fourthSent: string[] = [];
        const fourth = new BackgroundAgents(
            never,
            async (_userId, text) => {
                fourthSent.push(text);
            },
            2,
            file,
        );
        fourth.resume();
        await vi.waitFor(() => expect(fourthSent).toHaveLength(1));
        expect(fourthSent[0]).toContain('couldn\'t finish "Plan"');
        expect(fourth.list("u1").find((saved) => saved.id === interrupted.id)?.status).toBe("failed");
    });
});
