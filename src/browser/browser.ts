import { createHash } from "node:crypto";
import { Sandbox as Desktop } from "@e2b/desktop";
import { type Browser, chromium, type Download, type Locator, type Page } from "playwright-core";
import type { ElementInfo } from "./guard.js";
import type { SpidTransaction } from "./spid.js";

/** An image on the page, as the agent can pick it. */
export interface FoundImage {
    src: string;
    alt: string;
    width: number;
    height: number;
}

/** A file the page gave the browser to save: a "Download" button, a PDF made in the page. */
export interface DownloadedFile {
    /** The name the site gave it. */
    name: string;
    bytes: Uint8Array;
}

/** The one tab the agent works in. Playwright drives it; tests use a fake. */
/** A drop-down list: what it asks and the options it offers, in order. */
export interface SelectOptions {
    question: string;
    options: string[];
    /** The option chosen now, by index. */
    selected: number;
}

export interface BrowserTab {
    goto(url: string): Promise<void>;
    url(): string;
    title(): Promise<string>;
    /** The page as an accessibility tree, each element with a ref like `[ref=e12]`. */
    snapshot(): Promise<string>;
    /** What an element is, read before acting on it. */
    inspect(ref: string): Promise<ElementInfo>;
    /**
     * Clicks, and returns the file when the click made the browser download one. With
     * `waitForFileMs`, waits that long for a file the page is still preparing.
     */
    click(ref: string, waitForFileMs?: number): Promise<DownloadedFile | undefined>;
    type(ref: string, text: string, submit: boolean): Promise<void>;
    /** The options of a drop-down list (a `<select>`) as a person reads them, and the question it asks. */
    options(ref: string): Promise<SelectOptions>;
    /** Picks the option at `index` of a drop-down list, as a person would. */
    select(ref: string, index: number): Promise<void>;
    press(key: string): Promise<void>;
    scroll(direction: "up" | "down"): Promise<void>;
    back(): Promise<void>;
    /** A JPEG of the window, or of the page from the top when `fullPage`. */
    screenshot(fullPage: boolean): Promise<Uint8Array>;
    images(): Promise<FoundImage[]>;
    /** The SPID sign-in an identity provider's page is waiting for, if the page open now is one. */
    spidTransaction(): Promise<SpidTransaction | undefined>;
    /** Fetches a URL with the browser's cookies, so a file behind a sign-in comes too. */
    download(url: string): Promise<{ bytes: Uint8Array; contentType: string }>;
}

/** Where the live view of the user's browser is, for the server that relays it to their phone. */
export interface LiveViewTarget {
    /** `https://<port>-<sandbox>.e2b.app`, reachable only with `headers`. */
    origin: string;
    headers: Record<string, string>;
    /** The VNC password, new for every live view. */
    password: string;
}

export interface BrowserSession {
    tab(): Promise<BrowserTab>;
    /** Shows the browser's screen, so the user can sign in themselves. */
    liveView(): Promise<LiveViewTarget>;
}

/** One browser per user, kept between jobs with its sign-ins. */
export interface BrowserProvider {
    forUser(userId: string): Promise<BrowserSession>;
}

const STEP_MS = 15_000;
const SETTLE_MS = 700;
// Runs in the page, once: blobs the page makes are kept a minute after it revokes them, so a file it
// hands the browser and drops at once can still be read from here.
const KEEP_BLOBS = `(() => {
    if (window.__consciousBlobs) return;
    const kept = new Map();
    window.__consciousBlobs = kept;
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (object) => {
        const address = create(object);
        if (object instanceof Blob) kept.set(address, object);
        return address;
    };
    URL.revokeObjectURL = (address) => {
        setTimeout(() => {
            revoke(address);
            kept.delete(address);
        }, 60000);
    };
})()`;
const MAX_DOWNLOAD_BYTES = 20_000_000;
const MAX_SHOT_HEIGHT = 4_000;

/** The Playwright page behind a BrowserTab. */
export class PlaywrightTab implements BrowserTab {
    constructor(private readonly page: Page) {}

    async goto(url: string): Promise<void> {
        await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
        await this.settle();
    }

    url(): string {
        return this.page.url();
    }

    title(): Promise<string> {
        return this.page.title();
    }

    async snapshot(): Promise<string> {
        // Date pickers and menus grey out what can't be chosen with a "disabled" class only, which the
        // page tree doesn't show: say it the accessible way, so the agent doesn't click dead days.
        await this.page
            .evaluate(() => {
                for (const element of Array.from(document.querySelectorAll(".disabled:not([aria-disabled])"))) {
                    element.setAttribute("aria-disabled", "true");
                    // A table cell or a plain box can't show "disabled" in the tree: put it in its name.
                    const text = (element.textContent ?? "").trim();
                    const plain = ["td", "li", "span", "div"].includes(element.tagName.toLowerCase());
                    if (plain && text && text.length <= 30 && !element.hasAttribute("aria-label")) {
                        element.setAttribute("aria-label", `${text} (disabled)`);
                    }
                }
            })
            .catch(() => undefined);
        return this.page.ariaSnapshot({ mode: "ai", timeout: STEP_MS });
    }

    inspect(ref: string): Promise<ElementInfo> {
        // Runs in the page: plain JavaScript, nothing from outside the function.
        return this.page.getByRef(ref).evaluate((element: Element) => {
            const input = element as HTMLInputElement;
            const form = input.form ?? element.closest("form");
            const asks = new Set<"card" | "password">();
            for (const field of form ? Array.from(form.querySelectorAll("input")) : []) {
                const autocomplete = (field.getAttribute("autocomplete") ?? "").toLowerCase();
                const hint = `${field.name} ${field.id} ${autocomplete}`.toLowerCase();
                if (field.type === "password" || autocomplete.includes("password")) asks.add("password");
                if (autocomplete.startsWith("cc-") || /card|cvc|cvv|iban|security.?code/.test(hint)) asks.add("card");
            }
            const tag = element.tagName.toLowerCase();
            const type = (element.getAttribute("type") ?? "").toLowerCase();
            const role = element.getAttribute("role") ?? "";
            // A checkbox or radio, or a label around one, answers the question its group asks.
            const control = tag === "label" ? (element as HTMLLabelElement).control : element;
            const controlType = (control?.getAttribute("type") ?? "").toLowerCase();
            const controlRole = control?.getAttribute("role") ?? "";
            const choice =
                control &&
                (controlType === "radio" ||
                    controlType === "checkbox" ||
                    controlRole === "radio" ||
                    controlRole === "checkbox")
                    ? control
                    : undefined;
            // Many sites ask the question in a plain label beside the options ("Si", "No", "Ha Figli Minori"):
            // the text of the smallest box around all the options of a radio group, without their own labels.
            // Inline and unnamed: a named function here would not survive being sent to the page.
            const besideOptions = ((option: Element | undefined): string => {
                const groupName = option?.getAttribute("name");
                if (!option || !groupName) return "";
                const options = Array.from(option.ownerDocument.getElementsByName(groupName));
                if (options.length < 2) return "";
                const ids = new Set(options.map((other) => other.id).filter(Boolean));
                let box = option.parentElement;
                for (let depth = 0; box && depth < 4; depth++, box = box.parentElement) {
                    const around = box;
                    if (!options.every((other) => around.contains(other))) continue;
                    // A box that holds other fields too is the whole form, not this question.
                    const fields = Array.from(around.querySelectorAll("input,select,textarea,button"));
                    if (fields.some((field) => !options.includes(field as HTMLElement))) return "";
                    const copy = around.cloneNode(true) as HTMLElement;
                    for (const label of Array.from(copy.querySelectorAll("label"))) {
                        if (ids.has(label.htmlFor) || label.querySelector("input")) label.remove();
                    }
                    const rest = (copy.textContent ?? "").replace(/\s+/g, " ").trim();
                    if (rest) return rest;
                }
                return "";
            })(choice);
            // A checkbox or radio says what it means only in its label: "Conferma la presa visione…".
            const labels = Array.from(input.labels ?? [])
                .map((label) => label.innerText)
                .join(" ");
            return {
                tag,
                type,
                name: (
                    element.getAttribute("aria-label") ||
                    (element as HTMLElement).innerText ||
                    labels ||
                    input.value ||
                    element.getAttribute("title") ||
                    ""
                )
                    .trim()
                    .slice(0, 200),
                autocomplete: element.getAttribute("autocomplete") ?? "",
                fieldHint: `${element.getAttribute("name") ?? ""} ${element.id}`,
                formAsksFor: Array.from(asks),
                submitsForm:
                    Boolean(form) &&
                    ((tag === "button" && (type === "" || type === "submit")) ||
                        (tag === "input" && (type === "submit" || type === "image"))),
                navigates: tag === "a" && element.hasAttribute("href") && role !== "button",
                group: choice
                    ? (
                          choice.closest("fieldset")?.querySelector("legend")?.textContent ||
                          choice.closest("[role=radiogroup],[role=group]")?.getAttribute("aria-label") ||
                          besideOptions ||
                          ""
                      )
                          .trim()
                          .slice(0, 200)
                    : "",
            };
        });
    }

    async click(ref: string, waitForFileMs = 0): Promise<DownloadedFile | undefined> {
        // A page that makes a file in itself often revokes its blob right after the click: keep blobs a while.
        await this.page.evaluate(KEEP_BLOBS).catch(() => undefined);
        // A download can start during the click or while the page settles: catch it either way.
        let download: Download | undefined;
        const started = (file: Download) => {
            download ??= file;
        };
        this.page.on("download", started);
        try {
            const target = this.page.getByRef(ref);
            // Styled checkboxes and radios keep the real input far off the page and draw a box beside
            // their label, so a pointer can never reach them: click those in the page, as a person's
            // click on the drawn box would.
            const drawnElsewhere = await target
                .evaluate((element: Element) => {
                    const input = element as HTMLInputElement;
                    if (element.tagName.toLowerCase() !== "input" || !["checkbox", "radio"].includes(input.type)) {
                        return false;
                    }
                    const box = element.getBoundingClientRect();
                    return box.right <= 0 || box.bottom <= 0 || getComputedStyle(element).opacity === "0";
                })
                .catch(() => false);
            // A disabled button waits for something earlier on the page: say so at once, not after a timeout.
            if (await target.isDisabled({ timeout: 2_000 }).catch(() => false)) {
                throw new Error(
                    "Not clicked: it is disabled. The page wants something first (a choice or a field above it): read the page and do that, then click it again.",
                );
            }
            const covered = await this.coveredBy(target);
            if (covered) throw covered;
            if (drawnElsewhere) await target.evaluate((element: Element) => (element as HTMLElement).click());
            else await target.click({ timeout: STEP_MS });
            await this.settle();
            if (!download && waitForFileMs > 0) {
                download = await this.page.waitForEvent("download", { timeout: waitForFileMs }).catch(() => undefined);
            }
        } finally {
            this.page.off("download", started);
        }
        if (!download) return undefined;
        const name = download.suggestedFilename();
        // Read from the page or the site, never from what the browser saved: it runs on another
        // computer, where Playwright cannot read its files and hands back an empty one.
        const bytes = await this.fetchDownload(download.url()).catch(() => new Uint8Array());
        const failure = await download.failure().catch(() => null);
        await download.delete().catch(() => undefined);
        if (!bytes.length) {
            throw new Error(
                `The file "${name}" could not be read${failure ? ` (${failure})` : ""}. Nothing was saved: tell the user it did not work on your side, not the site's.`,
            );
        }
        if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error("The file is over 20 MB: too big to keep.");
        return { name, bytes };
    }

    /**
     * A dialog that opened over the page after the agent last read it ("this slot is no longer
     * available") swallows clicks: say what it says, so the agent deals with it instead of retrying.
     */
    private async coveredBy(target: Locator): Promise<Error | undefined> {
        // Runs in the page: the open dialog the element is not part of, if any.
        const said = await target
            .evaluate((element: Element) => {
                const open = Array.from(document.querySelectorAll("dialog[open], [aria-modal=true], .modal.show")).find(
                    (box) =>
                        !box.contains(element) &&
                        ((box as HTMLElement).offsetParent !== null || getComputedStyle(box).position === "fixed") &&
                        getComputedStyle(box).display !== "none" &&
                        getComputedStyle(box).visibility !== "hidden",
                );
                return open ? (open as HTMLElement).innerText.replace(/\s+/g, " ").trim().slice(0, 400) : "";
            })
            .catch(() => "");
        return said
            ? new Error(
                  `Not clicked: a dialog opened over the page and says: "${said}". Read the page and answer it (its buttons are there) before going on.`,
              )
            : undefined;
    }

    /**
     * The bytes of what the browser downloaded, read where they are: a blob from inside the page,
     * a file from the site with the browser's cookies.
     */
    private async fetchDownload(url: string): Promise<Uint8Array> {
        if (url.startsWith("blob:") || url.startsWith("data:")) {
            // Runs in the page: the blob kept by KEEP_BLOBS, or fetched while it still lives.
            const base64 = await this.page.evaluate(async (address: string) => {
                const kept = (window as unknown as { __consciousBlobs?: Map<string, Blob> }).__consciousBlobs;
                const blob = kept?.get(address) ?? (await (await fetch(address)).blob());
                const bytes = new Uint8Array(await blob.arrayBuffer());
                let binary = "";
                for (let index = 0; index < bytes.length; index += 0x8000) {
                    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
                }
                return btoa(binary);
            }, url);
            return new Uint8Array(Buffer.from(base64, "base64"));
        }
        return (await this.download(url)).bytes;
    }

    async type(ref: string, text: string, submit: boolean): Promise<void> {
        const field = this.page.getByRef(ref);
        await field.fill(text, { timeout: STEP_MS });
        if (submit) {
            await field.press("Enter", { timeout: STEP_MS });
            await this.settle();
        }
    }

    options(ref: string): Promise<SelectOptions> {
        // Runs in the page. Options can hold markup (<option><section> Me stesso </section></option>),
        // which the page tree shows with no name: read their text here.
        return this.page.getByRef(ref).evaluate((element: Element) => {
            if (element.tagName.toLowerCase() !== "select") throw new Error("not a drop-down list");
            const list = element as HTMLSelectElement;
            // Else the question is the label, legend or heading just before the list or a box around it.
            let before = "";
            for (let box: Element | null = list, up = 0; box && up < 4 && !before; box = box.parentElement, up++) {
                const previous = box.previousElementSibling;
                if (previous?.matches("label, legend, h2, h3, h4, h5, p, span")) before = previous.textContent ?? "";
            }
            const labelledBy = list.getAttribute("aria-labelledby");
            const question = (
                list.labels?.[0]?.textContent ||
                list.getAttribute("aria-label") ||
                (labelledBy ? document.getElementById(labelledBy)?.textContent : "") ||
                before ||
                ""
            )
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 200);
            return {
                question,
                options: Array.from(list.options).map((option) => option.text.replace(/\s+/g, " ").trim()),
                selected: list.selectedIndex,
            };
        });
    }

    async select(ref: string, index: number): Promise<void> {
        await this.page.getByRef(ref).selectOption({ index }, { timeout: STEP_MS });
        await this.settle();
    }

    async press(key: string): Promise<void> {
        await this.page.keyboard.press(key);
        await this.settle();
    }

    async scroll(direction: "up" | "down"): Promise<void> {
        await this.page.mouse.wheel(0, direction === "down" ? 700 : -700);
        await this.page.waitForTimeout(400);
    }

    async back(): Promise<void> {
        await this.page.goBack({ waitUntil: "domcontentloaded", timeout: 30_000 });
        await this.settle();
    }

    async screenshot(fullPage: boolean): Promise<Uint8Array> {
        if (!fullPage) return this.page.screenshot({ type: "jpeg", quality: 70, timeout: STEP_MS });
        const size = this.page.viewportSize() ?? { width: 1024, height: 768 };
        const height = await this.page.evaluate(() => document.documentElement.scrollHeight);
        return this.page.screenshot({
            type: "jpeg",
            quality: 70,
            timeout: STEP_MS,
            fullPage: true,
            clip: { x: 0, y: 0, width: size.width, height: Math.min(height, MAX_SHOT_HEIGHT) },
        });
    }

    images(): Promise<FoundImage[]> {
        return this.page.evaluate(() => {
            const seen = new Set<string>();
            const found: { src: string; alt: string; width: number; height: number }[] = [];
            const add = (src: string, alt: string, width: number, height: number) => {
                if (!src || src.startsWith("data:") || seen.has(src)) return;
                seen.add(src);
                found.push({ src, alt: alt.trim().slice(0, 120), width, height });
            };
            // The picture a page means to be shared comes first: products, articles, places.
            const shared = document.querySelector('meta[property="og:image"]')?.getAttribute("content");
            if (shared) add(new URL(shared, location.href).href, document.title, 0, 0);
            for (const image of Array.from(document.images)) {
                if (image.naturalWidth < 80 || image.naturalHeight < 80) continue;
                add(image.currentSrc || image.src, image.alt, image.naturalWidth, image.naturalHeight);
            }
            return found.slice(0, 40);
        });
    }

    spidTransaction(): Promise<SpidTransaction | undefined> {
        // Runs in the page. Poste ID keeps the transaction its QR code and app link share in `shtrans`.
        return this.page.evaluate(() => {
            const page = window as unknown as { shtrans?: unknown; maxtime?: unknown };
            if (typeof page.shtrans !== "string" || !page.shtrans) return undefined;
            const lifetime = Number(page.maxtime);
            return {
                host: location.hostname,
                id: page.shtrans,
                ...(lifetime > 0 ? { lifetimeSeconds: Math.round(lifetime / 1000) } : {}),
            };
        });
    }

    async download(url: string): Promise<{ bytes: Uint8Array; contentType: string }> {
        const response = await this.page.request.get(url, { timeout: 30_000 });
        if (!response.ok()) throw new Error(`The site answered ${response.status()} for that file`);
        return { bytes: await response.body(), contentType: response.headers()["content-type"] ?? "" };
    }

    /** Lets a page that keeps loading after its first bytes finish, without waiting forever. */
    private async settle(): Promise<void> {
        await this.page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
        // Single-page apps draw what a click asked for a moment after it (an Angular wizard's next
        // step, a list fetched from the server): give them that moment before reading the page.
        await this.page.waitForTimeout(SETTLE_MS);
    }
}

export interface E2BBrowserOptions {
    apiKey: string;
    domain?: string;
    /** An outbound HTTPS proxy, for hosts that cannot reach E2B directly. */
    proxy?: string;
    /** The E2B template with a desktop and Chrome. */
    template: string;
    /** Idle time before the browser's computer pauses. Pausing keeps its tabs and sign-ins. */
    idleMs: number;
}

const CDP_PORT = 9222;
const STREAM_PORT = 6080;
const PROFILE = "/home/user/.config/conscious-browser";
const CHROME = [
    "google-chrome",
    `--remote-debugging-port=${CDP_PORT}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${PROFILE}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-component-update",
    "--start-maximized",
    "about:blank",
].join(" ");
const TOKEN_HEADER = "e2b-traffic-access-token";
// Refresh the computer's idle timer at most this often; reconnect when it may have paused.
const TOUCH_MS = 30_000;
const RECONNECT_MARGIN_MS = 60_000;

const browserKey = (userId: string): string => createHash("sha256").update(userId).digest("hex").slice(0, 32);

/**
 * Each user's browser on an E2B desktop computer of its own, found again after a restart by a
 * hash of their id. Its URLs are private: only Conscious holds the token that opens them, so
 * nobody else can drive the browser or watch it.
 */
export class E2BBrowsers implements BrowserProvider {
    private readonly sessions = new Map<string, E2BBrowserSession>();

    constructor(private readonly options: E2BBrowserOptions) {}

    async forUser(userId: string): Promise<BrowserSession> {
        const session = this.sessions.get(userId) ?? new E2BBrowserSession(this.options, userId);
        this.sessions.set(userId, session);
        return session;
    }
}

class E2BBrowserSession implements BrowserSession {
    private computer?: Promise<Desktop>;
    private usedAt = 0;
    private touchedAt = 0;
    private browser?: Browser;
    private page?: Page;

    constructor(
        private readonly options: E2BBrowserOptions,
        private readonly userId: string,
    ) {}

    async tab(): Promise<BrowserTab> {
        return new PlaywrightTab(await this.connect());
    }

    async liveView(): Promise<LiveViewTarget> {
        const desktop = await this.desktop();
        // A view started by an earlier run of Conscious has a password nobody knows any more: start over.
        await desktop.commands.run("pkill x11vnc; pkill -f novnc_proxy; true").catch(() => undefined);
        await desktop.stream.start({ requireAuth: true });
        return {
            origin: `https://${desktop.getHost(STREAM_PORT)}`,
            headers: { [TOKEN_HEADER]: desktop.trafficAccessToken ?? "" },
            password: desktop.stream.getAuthKey(),
        };
    }

    private async connect(): Promise<Page> {
        const desktop = await this.desktop();
        if (this.browser?.isConnected() && this.page && !this.page.isClosed()) return this.page;
        await this.ensureChrome(desktop);
        const host = desktop.getHost(CDP_PORT);
        const headers = { [TOKEN_HEADER]: desktop.trafficAccessToken ?? "" };
        // Chrome names its socket after the host it was asked for, which E2B masks as localhost: keep the path.
        const version = (await (await fetch(`https://${host}/json/version`, { headers })).json()) as {
            webSocketDebuggerUrl: string;
        };
        const socket = `wss://${host}${new URL(version.webSocketDebuggerUrl).pathname}`;
        this.browser = await chromium.connectOverCDP(socket, { headers, timeout: 30_000 });
        const context = this.browser.contexts()[0] ?? (await this.browser.newContext());
        this.page =
            context.pages().find((page) => !page.url().startsWith("chrome://")) ??
            context.pages()[0] ??
            (await context.newPage());
        return this.page;
    }

    /** The user's browser computer: kept, resumed if it paused, or made the first time. */
    private async desktop(): Promise<Desktop> {
        const now = Date.now();
        const fresh = this.computer && now - this.usedAt < this.options.idleMs - RECONNECT_MARGIN_MS;
        if (!fresh) {
            this.computer = this.attach();
            this.browser = undefined;
            this.page = undefined;
        }
        this.usedAt = now;
        const computer = this.computer as Promise<Desktop>;
        try {
            const desktop = await computer;
            if (fresh && now - this.touchedAt > TOUCH_MS) {
                this.touchedAt = now;
                await desktop.setTimeout(this.options.idleMs);
            }
            return desktop;
        } catch (error) {
            if (this.computer === computer) this.computer = undefined;
            throw error;
        }
    }

    private async attach(): Promise<Desktop> {
        const { apiKey, domain, proxy, template, idleMs } = this.options;
        const connection = { apiKey, domain, proxy };
        const metadata = { "conscious-browser": browserKey(this.userId) };
        const [found] = await Desktop.list({ ...connection, query: { metadata }, limit: 1 }).nextItems();
        this.touchedAt = Date.now();
        // Connecting resumes a paused computer, with Chrome and its tabs as they were.
        if (found) return Desktop.connect(found.sandboxId, { ...connection, timeoutMs: idleMs });
        return Desktop.create(template, {
            ...connection,
            metadata,
            timeoutMs: idleMs,
            lifecycle: { onTimeout: "pause" },
            // Private URLs, and Chrome told its callers are local so it accepts remote control.
            // biome-ignore lint/suspicious/noTemplateCurlyInString: E2B fills in ${PORT} itself.
            network: { allowPublicTraffic: false, maskRequestHost: "localhost:${PORT}" },
            envs: {},
        });
    }

    private async ensureChrome(desktop: Desktop): Promise<void> {
        const running = await desktop.commands.run(
            `curl -s -o /dev/null -w '%{http_code}' localhost:${CDP_PORT}/json/version || true`,
        );
        if (running.stdout.trim() === "200") return;
        await desktop.commands.run(`${CHROME} >/tmp/chrome.log 2>&1`, {
            background: true,
            envs: { DISPLAY: desktop.display },
        });
        for (let attempt = 0; attempt < 30; attempt++) {
            const probe = await desktop.commands.run(
                `curl -s -o /dev/null -w '%{http_code}' localhost:${CDP_PORT}/json/version || true`,
            );
            if (probe.stdout.trim() === "200") return;
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
        throw new Error("The browser did not start");
    }
}
