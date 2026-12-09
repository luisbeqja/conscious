import type { Command } from "../invites/commands.js";

/** What the conversation commands need from the orchestrator. */
export interface Conversations {
    newConversation(userId: string): Promise<void>;
    /** Keeps what Conscious knows now as the save point. */
    savePoint(userId: string): Promise<void>;
    /** Back to the save point; false when there is none. */
    rewind(userId: string): Promise<boolean>;
}

/** How a command's outcome reaches the user once the work behind it is done. */
export type Tell = (userId: string, text: string) => Promise<void>;

const NEW = new Set(["/new", "/nuova"]);
const SAVE = new Set(["/savepoint", "/salva"]);
const REWIND = new Set(["/rewind", "/riavvolgi"]);

/**
 * Commands about the conversation, answered without the agent, which would otherwise read them with
 * the whole old conversation.
 * - /new starts a new conversation: what was said so far is set aside. Memory, reminders and agents stay.
 * - /savepoint keeps what Conscious knows now (memory, agents) as a save point.
 * - /rewind goes back to it with an empty conversation, to run the same demo again from the same start.
 */
export const conversationCommands =
    (conversations: Conversations, tell: Tell = async () => {}): Command =>
    (userId, text) => {
        // In a group Telegram writes /new@bot_name; the name is not needed here.
        const command = (text.trim().split(/\s+/)[0] ?? "").split("@")[0]?.toLowerCase() ?? "";
        const fail = (what: string) => (error: unknown) => {
            console.error(`[conversations] could not ${what} for ${userId}`, error);
            tell(userId, `Sorry, I could not ${what} 😕`).catch(() => {});
        };
        if (NEW.has(command)) {
            conversations.newConversation(userId).catch(fail("start a new conversation"));
            return "New conversation ✨ What we said before is set aside. I still remember what I know about you.";
        }
        if (SAVE.has(command)) {
            conversations
                .savePoint(userId)
                .then(() => tell(userId, "Save point kept 📌 Send /rewind to come back to what I know right now."))
                .catch(fail("keep the save point"));
            return "Keeping a save point…";
        }
        if (REWIND.has(command)) {
            conversations
                .rewind(userId)
                .then((back) =>
                    tell(
                        userId,
                        back
                            ? "Back at the save point ⏪ Memory and agents as they were, and a new conversation."
                            : "There is no save point yet. Send /savepoint first.",
                    ),
                )
                .catch(fail("go back to the save point"));
            return "Rewinding…";
        }
        return undefined;
    };
