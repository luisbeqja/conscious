import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
    type BackgroundAgents,
    type BackgroundTask,
    deadlineOf,
    EFFORT,
    type Harness,
} from "../agents/background-agents.js";
import { AGENTS_DIR, type AgentStore, dayIn, renderAgentList } from "../agents/resting-agents.js";
import type { BrowserProvider } from "../browser/browser.js";
import { notebookCapability } from "../capabilities/agents/capability.js";
import type { CapabilityRegistry } from "../capabilities/registry.js";
import type { Capability, ToolContext } from "../capabilities/types.js";
import type { Budgets } from "../config.js";
import { asSaid, type ConversationStore, withSentReplies } from "../conversations/store.js";
import { type IncomingFile, type OutgoingFile, prepareFiles, withoutImages } from "../media/incoming.js";
import { emptyMemory, isEmpty, type MemoryStore, renderMemory, SandboxMemoryStore } from "../memory/memory.js";
import type { Tracer } from "../observability/tracing.js";
import {
    buildAgentSection,
    buildBackgroundPrompt,
    buildCheckBrief,
    buildLaneBrief,
    buildNothingSentNote,
    buildSteeringMessage,
    buildSystemPrompt,
    buildTaskBrief,
    buildUserTurn,
    type PromptContext,
    renderRecentChat,
} from "../prompts/prompts.js";
import { loadOlderNotes, OLDER_NOTES } from "../sandbox/memory.js";
import type { Sandbox, SandboxProvider } from "../sandbox/sandbox.js";
import type { Reminder, Scheduler } from "../scheduler/scheduler.js";
import type { SkillLibrary } from "../skills/library.js";
import { withoutOldPages } from "./context.js";
import type { ModelRuntime } from "./models.js";
import type { Reactor } from "./reactions.js";
import { type AgentRunResult, type RunProgress, runAgent } from "./run-agent.js";
import { adaptTool } from "./tool-adapter.js";

export interface OrchestratorDeps {
    registry: CapabilityRegistry;
    store: ConversationStore;
    runtime: ModelRuntime;
    budgets: Budgets;
    timezone: string;
    scheduler: Scheduler;
    background: BackgroundAgents;
    /** The users' computers, for skills and files. */
    sandboxes?: SandboxProvider;
    /** What Conscious remembers about each user. Defaults to their computer when there is one. */
    memory?: MemoryStore;
    /** The skills on each computer. Only used with `sandboxes`. */
    skills?: SkillLibrary;
    /** Messages Conscious sent on its own since the user last wrote, so the next answer knows about them. */
    sent?: SentLog;
    /** The agents kept between background jobs, one per kind of job. */
    agents?: AgentStore;
    /** Decides apart from the answer whether a message gets an emoji. Without it, nothing reacts. */
    reactor?: Reactor;
    /** Where runs are traced (Langfuse). Without it, nothing is. */
    tracer?: Tracer;
    /** The users' browsers, so a rewind leaves no page of the old run open. */
    browsers?: BrowserProvider;
}

/** How one background run is set up and limited. */
interface RunOptions {
    signal?: AbortSignal;
    deadline?: number;
    budgets?: Budgets;
    harness?: Harness;
    /** How its messages reach the user. */
    say?: ToolContext["say"];
    /** How the links for the user's part of the job reach them. */
    handOff?: ToolContext["handOff"];
    /** How it asks the user something and waits for the answer. */
    askUser?: ToolContext["askUser"];
    /** Who the agent is and what it kept, when an agent of the user's does the job. */
    agent?: string;
    /** Only for the run that writes the job's answer. */
    notebook?: ToolContext["notebook"];
    onProgress?: (progress: RunProgress) => void;
    steering?: () => string[];
    beforeStop?: (wrote: string) => string | undefined;
}

/** An agent woken for a job: its name, what it kept, and the design it works with. */
interface Woken {
    name: string;
    section: string;
    harness: Harness;
}

// How long a job waits for the user to answer a question it asked.
const ASK_MINUTES = 10;

export class SentLog {
    private readonly pending = new Map<string, string[]>();

    record(userId: string, text: string): void {
        this.pending.set(userId, [...(this.pending.get(userId) ?? []), text]);
    }

    take(userId: string): string[] {
        const sent = this.pending.get(userId) ?? [];
        this.pending.delete(userId);
        return sent;
    }
}

/** How the user's chat takes part in one answer. */
export interface SendOptions {
    /** Puts a message in the chat the user wrote from, the moment the agent sends it. Else it is only returned. */
    say?: (text: string) => Promise<void>;
    /** Live progress, for a terminal or a typing indicator. */
    onProgress?: (progress: RunProgress) => void;
    /** Puts an emoji on the message being answered; false when the chat cannot show it. Without it nothing reacts. */
    react?: (emoji: string) => Promise<boolean>;
    /** Files that came with the message. */
    files?: readonly IncomingFile[];
    /** Sends a file into the chat. Without it the agent cannot send files. */
    sendFile?: (file: OutgoingFile) => Promise<void>;
    /** What the run is called in traces: a message unless said otherwise. */
    traceName?: string;
}

/** Where a save point is kept on the user's computer, and what it holds (memory/ has the older notes too). */
const SAVE_POINT = ".conscious/save-point.tgz";
const SAVED = ["memory", AGENTS_DIR] as const;

const FALLBACK = "Oops, something broke on my side. Try me again in a minute?";

/** How much of the chat the reaction model reads before the message it reacts to. */
const REACTION_CONTEXT = 6;

/** Messages one run may send, so a model caught in a loop cannot flood the user's chat. */
const MAX_MESSAGES = 5;

/** A run's way to the user: each message delivered at once and kept, up to `MAX_MESSAGES`. */
const speaker = (deliver: (text: string) => Promise<void>) => {
    const sent: string[] = [];
    const say = async (text: string) => {
        if (sent.length >= MAX_MESSAGES) {
            throw new Error(`You already sent ${MAX_MESSAGES} messages for this. Stop here.`);
        }
        await deliver(text);
        sent.push(text);
    };
    return { sent, say };
};

/** Reminds an agent, once, that it is stopping without having sent the user what it should. */
const remindOnce = (run: string, forgot: () => boolean, note: (wrote: string) => string) => {
    let reminded = false;
    return (wrote: string) => {
        if (reminded || !forgot()) return undefined;
        reminded = true;
        // How often this shows up says how well the model keeps to the message tool.
        console.warn(`[orchestrator] ${run} was about to end without sending anything; reminded once`);
        return note(wrote);
    };
};

const toolsFor = (capabilities: readonly Capability[], context: ToolContext) => {
    // Only the chat has `background`; it hands slow tools to a background agent instead of waiting on them.
    const registered = capabilities
        .flatMap((capability) => capability.tools)
        .filter((tool) => !(tool.backgroundOnly && context.background));
    return {
        tools: registered.map((tool) => adaptTool(tool, context)),
        effects: new Map(registered.map((tool) => [tool.name, tool.effect])),
    };
};

/**
 * The agent the user talks to. One message at a time per user, in the order they arrive;
 * long work goes to background agents so the conversation never waits on it.
 * It knows nothing about where the user is: the terminal today, WhatsApp later.
 */
export class Orchestrator {
    private readonly queues = new Map<string, Promise<unknown>>();
    private readonly memory?: MemoryStore;
    /** Where each user last wrote from, so Conscious can go on there when something they did elsewhere lands. */
    private readonly chats = new Map<string, { say?: SendOptions["say"]; sendFile?: SendOptions["sendFile"] }>();
    /** When each user's last message arrived. */
    private readonly lastMessage = new Map<string, number>();

    constructor(private readonly deps: OrchestratorDeps) {
        this.memory = deps.memory ?? (deps.sandboxes ? new SandboxMemoryStore(deps.sandboxes) : undefined);
    }

    /**
     * Answers one message. Messages from the same user wait for the one before them.
     * Resolves with what the user was sent, in order: none when a reaction said it all.
     */
    send(userId: string, text: string, options: SendOptions = {}): Promise<string[]> {
        this.lastMessage.set(userId, Date.now());
        if (options.say) this.chats.set(userId, { say: options.say, sendFile: options.sendFile });
        return this.enqueue(userId, text, options);
    }

    /**
     * Goes on with the user's request after something they did outside the chat: they approved a
     * sign-in in their SPID app, or clicked in the live view. Runs like a message of theirs, in the
     * chat they last wrote from, with `note` saying what happened. Skipped when they wrote since
     * `since` (they said so themselves) or never wrote from a chat Conscious can answer in.
     */
    resume(userId: string, note: string, since: number): Promise<string[]> {
        const chat = this.chats.get(userId);
        if (!chat || (this.lastMessage.get(userId) ?? 0) > since) return Promise.resolve([]);
        return this.enqueue(userId, note, { ...chat, traceName: "resume" });
    }

    private enqueue(userId: string, text: string, options: SendOptions): Promise<string[]> {
        const previous = this.queues.get(userId) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(() => this.handle(userId, text, options));
        this.queues.set(userId, next);
        return next;
    }

    async reset(userId: string): Promise<void> {
        await this.deps.store.save(userId, []);
    }

    /**
     * Sets the conversation aside so the next message starts with a clean context. Memory,
     * reminders and agents stay. Waits for any answer in progress, so it is not saved back after.
     */
    newConversation(userId: string): Promise<void> {
        const previous = this.queues.get(userId) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(() => this.deps.store.save(userId, []));
        this.queues.set(userId, next);
        return next;
    }

    /**
     * Keeps what Conscious knows now (memory, older notes and agents) as a save point on the user's
     * computer, to come back to with `rewind`. The conversation is not kept: a rewind starts it empty.
     * One save point per user; a new one replaces it. Waits for any answer in progress.
     */
    savePoint(userId: string): Promise<void> {
        return this.afterAnswer(userId, async () => {
            const sandbox = await this.computerOf(userId);
            const saved = await sandbox.run(
                `mkdir -p ${SAVED.join(" ")} .conscious && tar czf ${SAVE_POINT}.tmp ${SAVED.join(" ")} && mv ${SAVE_POINT}.tmp ${SAVE_POINT}`,
            );
            if (saved.exitCode !== 0) throw new Error(`could not keep the save point: ${saved.stderr}`);
        });
    }

    /**
     * Goes back to the save point, for a demo run again from the same start: memory, older notes and
     * agents as they were saved, an empty conversation, no background work, and no sign-in watch going
     * on with the old request. Reminders stay. False when there is no save point yet.
     */
    rewind(userId: string): Promise<boolean> {
        return this.afterAnswer(userId, async () => {
            const sandbox = await this.computerOf(userId);
            if ((await sandbox.run(`test -f ${SAVE_POINT}`)).exitCode !== 0) return false;
            const { background, sent, store } = this.deps;
            // Old jobs, running or finished, belong to the old run: the chat must not bring them up.
            background.forget(userId);
            sent?.take(userId);
            // A sign-in watch goes on only when the user has not written since it started.
            this.lastMessage.set(userId, Date.now());
            const back = await sandbox.run(
                `tar tzf ${SAVE_POINT} > /dev/null && rm -rf ${SAVED.join(" ")} && tar xzf ${SAVE_POINT}`,
            );
            if (back.exitCode !== 0) throw new Error(`could not go back to the save point: ${back.stderr}`);
            await store.save(userId, []);
            await this.blankBrowser(userId);
            return true;
        });
    }

    /**
     * Leaves the user's browser on an empty page, so the next run doesn't start on the old run's last
     * page (a sign-in that expired, a half-filled form). Sign-ins stay. A failure here is only logged.
     */
    private async blankBrowser(userId: string): Promise<void> {
        const { browsers } = this.deps;
        if (!browsers) return;
        try {
            await (await (await browsers.forUser(userId)).tab()).goto("about:blank");
        } catch (error) {
            console.warn(`[orchestrator] could not empty ${userId}'s browser on rewind`, error);
        }
    }

    /** Runs `job` once the answer in progress for the user is done, and before the next message. */
    private afterAnswer<T>(userId: string, job: () => Promise<T>): Promise<T> {
        const previous = this.queues.get(userId) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(job);
        this.queues.set(userId, next);
        return next;
    }

    private async computerOf(userId: string): Promise<Sandbox> {
        if (!this.deps.sandboxes) throw new Error("save points need a computer (E2B)");
        return this.deps.sandboxes.forUser(userId);
    }

    /**
     * Forgets the user entirely, so the next message is a first meeting: the conversation, memory,
     * reminders and checks, and background work. Files and learned skills on their computer stay.
     * Waits for any answer in progress, so nothing half-finished is saved after the wipe.
     */
    startFresh(userId: string): Promise<void> {
        const previous = this.queues.get(userId) ?? Promise.resolve();
        const next = previous
            .catch(() => {})
            .then(async () => {
                const { store, scheduler, background, sandboxes, sent } = this.deps;
                for (const task of background.running(userId)) background.cancel(userId, task.id);
                for (const reminder of scheduler.list(userId)) scheduler.cancel(userId, reminder.id);
                sent?.take(userId);
                await store.save(userId, []);
                await this.memory?.save(userId, emptyMemory());
                await this.deps.agents?.forgetAll(userId);
                if (sandboxes) await (await sandboxes.forUser(userId)).run(`rm -f ${OLDER_NOTES}`);
            });
        this.queues.set(userId, next);
        return next;
    }

    /**
     * The reaction to a message: a small model of its own decides whether a friend would react,
     * and with which emoji, beside the answer and never blocking it. True when one landed.
     */
    private async reactTo(
        userId: string,
        text: string,
        history: readonly AgentMessage[],
        options: SendOptions,
    ): Promise<boolean> {
        const { reactor } = this.deps;
        if (!reactor || !options.react) return false;
        try {
            const emoji = await reactor.choose(renderRecentChat(history, text, REACTION_CONTEXT));
            return emoji !== undefined && (await options.react(emoji));
        } catch (error) {
            console.warn(`[reactions] no reaction for ${userId}:`, error instanceof Error ? error.message : error);
            return false;
        }
    }

    private async handle(userId: string, text: string, options: SendOptions): Promise<string[]> {
        const { store, registry, runtime, budgets, timezone, scheduler, background } = this.deps;
        const capabilities = await registry.available(userId);
        const { sent, say } = speaker(async (message) => options.say?.(message));
        const history = withSentReplies(await store.load(userId));
        // Started first, so it usually lands before the agent could end without a word.
        let reacted = false;
        // Whether the agent did anything for the user besides talking: that always needs telling.
        let acted = false;
        const reacting = this.reactTo(userId, text || "(a photo or a file)", history, options).then((done) => {
            reacted = done;
        });
        const { tools, effects } = toolsFor(capabilities, {
            userId,
            timezone,
            scheduler,
            background,
            say,
            recentChat: renderRecentChat(history, text),
            sendFile: options.sendFile,
            seesImages: runtime.model.input.includes("image"),
        });
        const files = options.files?.length
            ? await prepareFiles(options.files, {
                  seesImages: runtime.model.input.includes("image"),
                  sandbox: await this.deps.sandboxes?.forUser(userId).catch(() => undefined),
              })
            : { notes: [], images: [] };
        const trace = this.deps.tracer?.start({
            name: options.traceName ?? "message",
            userId,
            input: text,
            model: runtime.model.id,
        });
        const result = await runAgent({
            trace,
            runtime,
            systemPrompt: buildSystemPrompt(registry.renderIndex(capabilities), {
                ...(await this.context(userId)),
                agents: await this.agentList(userId),
            }),
            tools,
            effects,
            history,
            prompt: buildUserTurn(text, {
                now: new Date(),
                timezone,
                finished: background.takeUnreported(userId),
                running: background.running(userId),
                sent: this.deps.sent?.take(userId),
                files: files.notes,
            }),
            images: files.images,
            budgets,
            sessionId: userId,
            onProgress: (progress) => {
                if (progress.type === "tool") acted = true;
                options.onProgress?.(progress);
            },
            // A reaction that landed in time answers a message that needed no words, not one the agent
            // did something for (a reminder set, a search run): then it is asked for words.
            beforeStop: remindOnce(
                `the answer to ${userId}`,
                () => !sent.length && (!reacted || acted),
                (wrote) => buildNothingSentNote("message", wrote, acted),
            ),
        });
        await reacting;
        // Pages and screenshots are not kept: the next message would pay to read them all again.
        await store.save(
            userId,
            withoutImages(withoutOldPages([...history, ...asSaid(result.messages.slice(history.length))], false)),
        );
        // Silence is the agent's to choose; a run that broke before it said anything is not.
        if (!sent.length && result.status !== "completed") {
            await options.say?.(FALLBACK);
            sent.push(FALLBACK);
        }
        return sent;
    }

    /**
     * What a background agent runs: its own loop with the capabilities and method the orchestrator
     * chose for the job, never more background work. A job split into parts runs each part in a
     * sub-agent of its own at the same time, then one more puts their findings together and sends
     * the user the result. Resolves with that agent's notes.
     */
    runBackgroundTask = async (task: BackgroundTask, signal: AbortSignal): Promise<string> => {
        const { background, agents } = this.deps;
        const effort = EFFORT[task.effort];
        const deadline = deadlineOf(task);
        const woken = await this.wake(task);
        const options = (): RunOptions => {
            let read = task.messages.length;
            return {
                signal,
                harness: woken?.harness ?? task.harness,
                agent: woken?.section,
                say: (text) => background.tellUser(task.id, text),
                handOff: (text) => background.handOff(task.id, text),
                askUser: async (question) => {
                    const answer = await background.ask(task.id, question, Date.now() + ASK_MINUTES * 60_000, signal);
                    // The answer came back from the tool: not again as a note between steps.
                    read = task.messages.length;
                    return answer;
                },
                onProgress: (progress) => {
                    if (progress.type === "tool") background.progress(task.id, progress.name);
                },
                steering: () => {
                    const fresh = task.messages.slice(read);
                    read = task.messages.length;
                    return fresh.map(buildSteeringMessage);
                },
                deadline,
                budgets: {
                    ...this.deps.budgets,
                    maxTurnsPerRun: effort.maxTurns,
                    maxToolCallsPerRun: effort.maxToolCalls,
                },
            };
        };
        const lanes = task.harness.lanes ?? [];
        // The parts stop early enough to leave time for putting them together.
        const lanesDeadline = task.startedAt.getTime() + (deadline - task.startedAt.getTime()) * 0.75;
        try {
            await Promise.all(
                lanes.map(async (lane, index) => {
                    lane.status = "running";
                    try {
                        const { status, text } = await this.runAlone(
                            task.userId,
                            `background-${task.id}-${index + 1}`,
                            buildLaneBrief(task, lane),
                            { ...options(), deadline: lanesDeadline },
                        );
                        if (status === "failed" || !text) throw new Error("the sub-agent did not finish");
                        lane.result = text;
                        lane.status = "done";
                    } catch (error) {
                        lane.status = "failed";
                        lane.result = error instanceof Error ? error.message : String(error);
                    }
                }),
            );
            // Only the agent that writes the answer rewrites the notebook: the parts saw only their part.
            let answered = false;
            const result = await this.runAlone(task.userId, `background-${task.id}`, buildTaskBrief(task), {
                ...options(),
                say: async (text) => {
                    await background.tellUser(task.id, text);
                    answered = true;
                },
                notebook:
                    woken && agents ? { save: (notes) => agents.saveNotes(task.userId, woken.name, notes) } : undefined,
                beforeStop: remindOnce(
                    `background task ${task.id}`,
                    () => !answered,
                    (wrote) => buildNothingSentNote("job", wrote),
                ),
            });
            if (result.status === "failed") throw new Error("the sub-agent did not finish");
            if (!answered) throw new Error("I lost the answer before sending it");
            await this.logRun(task, woken, "done", result.text);
            return result.text;
        } catch (error) {
            const reason =
                task.status === "cancelled"
                    ? "cancelled"
                    : `did not finish: ${error instanceof Error ? error.message : String(error)}`;
            await this.logRun(task, woken, reason);
            throw error;
        }
    };

    /**
     * The agent a job belongs to, woken with what it kept from its earlier jobs, or made now from
     * the design the orchestrator wrote for it. A computer that cannot be reached runs the job
     * without one rather than not at all.
     */
    private async wake(task: BackgroundTask): Promise<Woken | undefined> {
        const { agents, timezone } = this.deps;
        if (!agents || !task.agent) return undefined;
        const { userId } = task;
        try {
            const existing = await agents.load(userId, task.agent.name);
            const agent =
                existing ??
                (await agents.create(userId, {
                    name: task.agent.name,
                    description: task.agent.description?.trim() || task.title,
                    capabilities: task.harness.capabilities ?? [],
                    method: task.harness.instructions?.trim() ?? "",
                    created: dayIn(timezone),
                }));
            const capabilities = task.harness.capabilities?.length ? task.harness.capabilities : agent.capabilities;
            const [notes, runs] = await Promise.all([
                agents.notes(userId, agent.name),
                agents.runs(userId, agent.name),
            ]);
            // Its earlier answers are files it can open only with the computer's tools.
            const canOpen = agents.onComputer && (!capabilities.length || capabilities.includes("computer"));
            const instructions = task.harness.instructions?.trim();
            return {
                name: agent.name,
                section: buildAgentSection(
                    agent,
                    notes,
                    runs,
                    canOpen ? `${AGENTS_DIR}/${agent.name}/runs/` : undefined,
                ),
                harness: {
                    ...task.harness,
                    capabilities,
                    // The agent's method is in its section; what the orchestrator wrote is added only when it differs.
                    instructions: instructions && instructions !== agent.method ? instructions : undefined,
                },
            };
        } catch (error) {
            console.error(`[agents] could not wake ${task.agent.name} for ${userId}`, error);
            return undefined;
        }
    }

    /** Writes the job down in the agent's log, with what the user was sent. Never fails the job. */
    private async logRun(task: BackgroundTask, woken: Woken | undefined, status: string, notes?: string) {
        const { agents, timezone } = this.deps;
        if (!agents || !woken) return;
        await agents
            .logRun(task.userId, woken.name, {
                date: dayIn(timezone),
                taskId: task.id,
                title: task.title,
                brief: task.brief,
                status,
                sent: task.updates,
                notes,
            })
            .catch((error) => console.error(`[agents] could not log ${task.id} for ${woken.name}`, error));
    }

    /**
     * A scheduled check firing: an agent does the job on its own and messages the user through `say`
     * only when it found something worth it. Resolves with what it sent: none when it found nothing.
     */
    runCheck = async (reminder: Reminder, say: (text: string) => Promise<void>): Promise<string[]> => {
        const speaking = speaker(say);
        await this.runAlone(
            reminder.userId,
            `check-${reminder.id}-${Date.now()}`,
            buildCheckBrief(reminder.text, reminder.check ?? reminder.text),
            { say: speaking.say },
        );
        return speaking.sent;
    };

    private async runAlone(
        userId: string,
        sessionId: string,
        brief: string,
        limits: RunOptions = {},
    ): Promise<AgentRunResult> {
        const { registry, runtime, timezone, scheduler } = this.deps;
        const chosen = new Set(limits.harness?.capabilities ?? []);
        // Its job came from a brief, not a message, so there is nothing to react to.
        const capabilities = [
            ...(await registry.available(userId)).filter(
                (capability) =>
                    capability.id !== "background" &&
                    // The agents are the orchestrator's to manage; a sub-agent keeps only its own notebook.
                    capability.id !== "agents" &&
                    // Memory stays: the sub-agent is still Conscious, and knows the user. The chat is how it speaks.
                    (!chosen.size ||
                        chosen.has(capability.id) ||
                        capability.id === "memory" ||
                        capability.id === "chat"),
            ),
            ...(limits.notebook ? [notebookCapability] : []),
        ];
        const { tools, effects } = toolsFor(capabilities, {
            userId,
            timezone,
            scheduler,
            say: limits.say,
            handOff: limits.handOff,
            askUser: limits.askUser,
            signal: limits.signal,
            notebook: limits.notebook,
            seesImages: runtime.model.input.includes("image"),
        });
        return runAgent({
            trace: this.deps.tracer?.start({
                name: sessionId.startsWith("check-") ? "check" : "background",
                userId,
                input: brief,
                model: runtime.model.id,
            }),
            runtime,
            systemPrompt: buildBackgroundPrompt(
                registry.renderIndex(capabilities),
                await this.context(userId),
                limits.harness?.instructions,
                limits.agent,
            ),
            tools,
            effects,
            history: [],
            prompt: buildUserTurn(brief, { now: new Date(), timezone, finished: [], running: [] }),
            budgets: limits.budgets ?? this.deps.budgets,
            sessionId,
            signal: limits.signal,
            deadline: limits.deadline,
            onProgress: limits.onProgress,
            steering: limits.steering,
            lastWords: limits.notebook ? new Set(["notebook_save_notes"]) : undefined,
            beforeStop: limits.beforeStop,
        });
    }

    /** The agents the orchestrator can give a job to. A computer that cannot be reached lists none, for one message. */
    private async agentList(userId: string): Promise<string | undefined> {
        const { agents } = this.deps;
        if (!agents) return undefined;
        try {
            return renderAgentList(await agents.list(userId));
        } catch (error) {
            console.error(`[orchestrator] could not list the agents for ${userId}`, error);
            return "(Your computer could not be reached, so the list is unavailable for this message.)";
        }
    }

    /** A computer that cannot be reached costs the user their memory and skills for one message, not the answer. */
    private async context(userId: string): Promise<PromptContext> {
        const { sandboxes, skills } = this.deps;
        const unreachable = "(Your computer could not be reached, so this is unavailable for this message.)";
        const failed = (error: unknown) => {
            console.error(`[orchestrator] could not read the computer for ${userId}`, error);
            return unreachable;
        };
        const loaded = await this.memory?.load(userId).catch(failed);
        const memory = typeof loaded === "object" ? renderMemory(loaded) : loaded;
        // Only a memory that was read and is empty means a new user; one that failed to load does not.
        const isNew = typeof loaded === "object" && isEmpty(loaded);
        if (!sandboxes) return { memory, firstMeeting: isNew };
        try {
            const sandbox = await sandboxes.forUser(userId);
            const [notes, skillList] = await Promise.all([
                loadOlderNotes(sandbox),
                skills ? skills.render(sandbox) : "None yet.",
            ]);
            return {
                memory: notes ? `${memory}\n\nOlder notes, from before the memory tools:\n${notes}` : memory,
                skills: skillList,
                firstMeeting: isNew && !notes,
            };
        } catch (error) {
            return { memory, skills: failed(error), firstMeeting: false };
        }
    }
}
