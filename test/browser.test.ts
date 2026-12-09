import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type {
    BrowserProvider,
    BrowserTab,
    DownloadedFile,
    FoundImage,
    LiveViewTarget,
    SelectOptions,
} from "../src/browser/browser.js";
import {
    clickIsCommit,
    clickIsDeclaration,
    commitWord,
    type ElementInfo,
    typingIsRefused,
} from "../src/browser/guard.js";
import { LiveViews, relayLiveView, serveLiveView } from "../src/browser/live-view.js";
import { appApproval, type SpidTransaction } from "../src/browser/spid.js";
import { createBrowserCapability } from "../src/capabilities/browser/capability.js";
import type { ToolContext } from "../src/capabilities/types.js";
import { adaptTool } from "../src/engine/tool-adapter.js";
import { Scheduler } from "../src/scheduler/scheduler.js";
import { FakeSandboxes } from "./fake-sandbox.js";

const element = (overrides: Partial<ElementInfo> = {}): ElementInfo => ({
    tag: "button",
    type: "",
    name: "",
    autocomplete: "",
    fieldHint: "",
    formAsksFor: [],
    submitsForm: false,
    navigates: false,
    ...overrides,
});

describe("the commit guard", () => {
    it("finds the words that pay, book, send or delete, in the users' languages", () => {
        expect(commitWord("Pay now")).toBeDefined();
        expect(commitWord("Pay €612 with card")).toBe("pay");
        expect(commitWord("Prenota ora")).toBeDefined();
        expect(commitWord("Réserver")).toBe("reserver");
        expect(commitWord("Zahlungspflichtig bestellen")).toBeDefined();
        expect(commitWord("Send")).toBe("send");
        expect(commitWord("Elimina account")).toBe("elimina");
    });

    it("leaves alone what only looks like it: cookie banners, filters, carts, checkout pages, other words", () => {
        for (const label of [
            "Accept all cookies",
            "Apply filters",
            "Add to cart",
            "Proceed to checkout",
            "PayPal",
            "Books",
            "Facebook",
            "Ordina per prezzo",
            "Search flights",
        ]) {
            expect(commitWord(label), label).toBeUndefined();
        }
    });

    it("refuses a commit button but lets a link with the same word open its page", () => {
        expect(clickIsCommit(element({ name: "Post" }))).toContain('"post"');
        expect(clickIsCommit(element({ tag: "a", name: "Post office", navigates: true }))).toBeUndefined();
        expect(clickIsCommit(element({ name: "Continue", submitsForm: true, formAsksFor: ["card"] }))).toContain(
            "card details",
        );
        expect(
            clickIsCommit(element({ name: "Log in", submitsForm: true, formAsksFor: ["password"] })),
        ).toBeUndefined();
    });

    it("never types a password or card details", () => {
        expect(typingIsRefused(element({ tag: "input", type: "password" }))).toBe("password");
        expect(typingIsRefused(element({ tag: "input", autocomplete: "current-password" }))).toBe("password");
        expect(typingIsRefused(element({ tag: "input", autocomplete: "cc-number" }))).toBe("card");
        expect(typingIsRefused(element({ tag: "input", fieldHint: "cardNumber card-number" }))).toBe("card");
        expect(typingIsRefused(element({ tag: "input", type: "search", fieldHint: "q" }))).toBeUndefined();
    });

    it("leaves declarations in the user's name to the user, as for a stamp-duty exemption", () => {
        expect(clickIsDeclaration(element({ name: "Dichiaro di aver letto e compreso" }))).toContain('"dichiaro"');
        // A stamp-duty exemption: the option itself, and a reason picked from the list of reasons.
        expect(
            clickIsDeclaration(element({ tag: "input", type: "radio", name: "In esenzione da imposta di bollo" })),
        ).toBeDefined();
        expect(
            clickIsDeclaration(
                element({
                    tag: "input",
                    type: "radio",
                    name: "Nell'ambito di un procedimento di separazione o divorzio",
                    group: "Motivi di esenzione",
                }),
            ),
        ).toContain("Motivi di esenzione");
        expect(
            clickIsDeclaration(element({ tag: "a", name: "Dichiarazione di accessibilità", navigates: true })),
        ).toBeUndefined();
    });

    it("lets the agent through the steps that only move a form along", () => {
        for (const label of [
            "Accetta tutti i cookie",
            "Avanti",
            "Prosegui",
            "Conferma e accedi al servizio",
            "Ottieni",
            "Scarica autocertificazione",
            "Entra con SPID",
            "Di residenza",
            "In bollo Con pagamento",
            // Consents the job needs: Poste ID passing on the tax code, a privacy notice read.
            "ACCONSENTO",
            "Autorizzo",
            "Conferma la presa visione dell'Informativa della Privacy",
        ]) {
            expect(clickIsDeclaration(element({ name: label })), label).toBeUndefined();
            expect(clickIsCommit(element({ name: label })), label).toBeUndefined();
        }
    });

    it("waits for the user's yes before authorizing a payment", () => {
        expect(clickIsCommit(element({ name: "Autorizzo l'addebito" }))).toBeDefined();
        expect(clickIsCommit(element({ name: "Autorizzo il pagamento" }))).toBeDefined();
    });

    it("waits for the user's yes before booking at a public office or sending them a declaration", () => {
        // Agenda Passaporto books with "Salva Appuntamento"; ANPR sends a change of residence with "Invio dichiarazione".
        expect(clickIsCommit(element({ name: "Salva Appuntamento" }))).toContain('"salva appuntamento"');
        expect(clickIsCommit(element({ name: "Conferma l'appuntamento" }))).toBeDefined();
        expect(clickIsCommit(element({ name: "Invio dichiarazione" }))).toContain('"invio"');
        expect(clickIsCommit(element({ name: "Invio dichiarazione per convalida" }))).toBeDefined();
        expect(clickIsDeclaration(element({ name: "Convalida dichiarazione" }))).toBeDefined();
        // Saving a form section or moving on stays the agent's.
        for (const label of ["Salva", "Salva i dati e vai Avanti", "Continua", "Indietro", "Scegli la sede"]) {
            expect(clickIsCommit(element({ name: label })), label).toBeUndefined();
            expect(clickIsDeclaration(element({ name: label })), label).toBeUndefined();
        }
    });

    it("leaves to the user the questions only they can answer about themselves, as on a passport application", () => {
        for (const group of ["Ha Figli Minori", "Motivi Ostativi alla Richiesta del Passaporto"]) {
            for (const answer of ["Si", "No"]) {
                expect(
                    clickIsDeclaration(element({ tag: "input", type: "radio", name: answer, group })),
                    `${group}: ${answer}`,
                ).toContain(group);
            }
        }
        // The rest of that form is plain data the agent may fill in.
        expect(clickIsDeclaration(element({ tag: "input", type: "radio", name: "M", group: "Sesso" }))).toBeUndefined();
        expect(
            clickIsDeclaration(element({ tag: "input", type: "radio", name: "Ritiro presso Ufficio Passaporti" })),
        ).toBeUndefined();
    });
});

/** A tab made of a script: each ref is an element, each step is recorded. */
class FakeTab implements BrowserTab {
    readonly steps: string[] = [];
    address = "about:blank";
    tree = '- button "Search" [ref=e1]';
    constructor(
        private readonly elements: Record<string, ElementInfo> = {},
        private readonly files: Record<string, { bytes: Uint8Array; contentType: string }> = {},
    ) {}
    async goto(url: string) {
        this.address = url;
        this.steps.push(`goto ${url}`);
    }
    url() {
        return this.address;
    }
    async title() {
        return "A page";
    }
    async snapshot() {
        this.steps.push("snapshot");
        return this.tree;
    }
    async inspect(ref: string) {
        const found = this.elements[ref];
        if (!found) throw new Error(`no ${ref}`);
        return found;
    }
    /** Files a click on a ref downloads, and how long the page takes to make them. */
    readonly downloads: Record<string, { file: DownloadedFile; afterMs?: number }> = {};
    async click(ref: string, waitForFileMs = 0) {
        this.steps.push(`click ${ref}${waitForFileMs ? ` wait ${waitForFileMs}` : ""}`);
        const made = this.downloads[ref];
        if (!made || (made.afterMs ?? 0) > waitForFileMs) return undefined;
        return made.file;
    }
    async type(ref: string, text: string, submit: boolean) {
        this.steps.push(`type ${ref} ${text}${submit ? " ⏎" : ""}`);
    }
    /** Drop-down lists by ref. */
    readonly lists: Record<string, SelectOptions> = {};
    async options(ref: string) {
        const list = this.lists[ref];
        if (!list) throw new Error("not a drop-down list");
        return list;
    }
    async select(ref: string, index: number) {
        this.steps.push(`select ${ref} ${index}`);
    }
    async press(key: string) {
        this.steps.push(`press ${key}`);
    }
    async scroll(direction: "up" | "down") {
        this.steps.push(`scroll ${direction}`);
    }
    async back() {
        this.steps.push("back");
    }
    async screenshot() {
        return new Uint8Array([0xff, 0xd8, 0xff]);
    }
    async images(): Promise<FoundImage[]> {
        return [
            { src: "https://shop.example/small.jpg", alt: "", width: 100, height: 100 },
            { src: "https://shop.example/big.jpg", alt: "The tram", width: 1200, height: 800 },
        ];
    }
    transaction?: SpidTransaction;
    async spidTransaction() {
        return this.transaction;
    }
    async download(url: string) {
        const file = this.files[url];
        if (!file) throw new Error("404");
        return file;
    }
}

const setUp = (tab: FakeTab, seesImages = true, resumed?: { userId: string; note: string; since: number }[]) => {
    const sandboxes = new FakeSandboxes();
    const views = new LiveViews("https://conscious.example", () => 0);
    const target: LiveViewTarget = {
        origin: "https://6080-x.e2b.app",
        headers: { "e2b-traffic-access-token": "t" },
        password: "pw",
    };
    const browsers: BrowserProvider = { forUser: async () => ({ tab: async () => tab, liveView: async () => target }) };
    const capability = createBrowserCapability(
        browsers,
        views,
        sandboxes,
        () => new Date("2026-10-25T12:00:00Z"),
        resumed
            ? {
                  pollMs: 5,
                  resume: async (userId, note, since) => void resumed.push({ userId, note, since }),
              }
            : {},
    );
    const context: ToolContext = {
        userId: "me",
        timezone: "Europe/Rome",
        scheduler: new Scheduler(async () => {}),
        seesImages,
    };
    const tool = (name: string) => {
        const found = capability.tools.find((candidate) => candidate.name === name);
        if (!found) throw new Error(name);
        return found;
    };
    const call = async (name: string, params: Record<string, unknown>) => tool(name).execute(params as never, context);
    return { sandboxes, views, call, tool, context };
};

describe("the browser tools", () => {
    it("opens a page and reads a long one in parts, from the same tree", async () => {
        const tab = new FakeTab();
        tab.tree = "x".repeat(25_000);
        const { call } = setUp(tab);
        const opened = (await call("browser_open_page", { url: "https://example.com" })).data as Record<string, string>;
        expect(opened.page).toHaveLength(10_000);
        expect(opened.more).toContain("from=10000");
        const next = (await call("browser_read_page", { from: 20_000 })).data as Record<string, string>;
        expect(next.page).toHaveLength(5_000);
        expect(next.more).toBeUndefined();
        expect(tab.steps.filter((step) => step === "snapshot")).toHaveLength(1);
        await expect(call("browser_open_page", { url: "example.com" })).rejects.toThrow(/https:/);
    });

    it("clicks what is safe and refuses what would pay, book or send", async () => {
        const tab = new FakeTab({
            e1: element({ name: "Show more flights" }),
            e2: element({ name: "Book now" }),
            e3: element({ name: "Continue", submitsForm: true, formAsksFor: ["card"] }),
        });
        const { call } = setUp(tab);
        await call("browser_click", { ref: "e1" });
        await expect(call("browser_click", { ref: "e2" })).rejects.toThrow(
            /Not done: "Book now" would act for the user/,
        );
        await expect(call("browser_click", { ref: "e3" })).rejects.toThrow(/card details/);
        expect(tab.steps.filter((step) => step.startsWith("click"))).toEqual(["click e1"]);
    });

    it("picks from a drop-down list by what its options say, and lists them when asked", async () => {
        const tab = new FakeTab({ e5: element({ tag: "select", name: "" }) });
        tab.lists.e5 = { question: "", options: ["Altro richiedente", "Me stesso"], selected: 0 };
        const { call } = setUp(tab);
        const listed = await call("browser_select_option", { ref: "e5" });
        expect(listed.data).toMatchObject({
            options: ["Altro richiedente", "Me stesso"],
            selected: "Altro richiedente",
        });
        const unknown = await call("browser_select_option", { ref: "e5", option: "Myself" });
        expect(unknown.guidance).toMatch(/No option says "Myself"/);
        const picked = (await call("browser_select_option", { ref: "e5", option: " me  stesso" })).data;
        expect(picked).toMatchObject({ picked: "Me stesso" });
        await call("browser_select_option", { ref: "e5", option: "altro" });
        expect(tab.steps.filter((step) => step.startsWith("select"))).toEqual(["select e5 1", "select e5 0"]);
    });

    it("refuses an option that declares for the user or acts for them, like a click", async () => {
        const tab = new FakeTab({ e6: element({ tag: "select" }), e7: element({ tag: "select" }) });
        tab.lists.e6 = {
            question: "Motivi ostativi alla richiesta del passaporto",
            options: ["", "No", "Si"],
            selected: 0,
        };
        tab.lists.e7 = { question: "Then", options: ["Keep as draft", "Send now"], selected: 0 };
        const { call } = setUp(tab);
        await expect(call("browser_select_option", { ref: "e6", option: "No" })).rejects.toThrow(
            /would declare something in the user's name/,
        );
        await expect(call("browser_select_option", { ref: "e7", option: "Send now" })).rejects.toThrow(
            /would act for the user/,
        );
        await call("browser_select_option", { ref: "e7", option: "Keep as draft" });
        expect(tab.steps.filter((step) => step.startsWith("select"))).toEqual(["select e7 0"]);
    });

    it("types and searches, but never a password or a card, and never submits a card form", async () => {
        const tab = new FakeTab({
            e1: element({ tag: "input", type: "search", name: "Where to?" }),
            e2: element({ tag: "input", type: "password" }),
            e3: element({ tag: "input", autocomplete: "cc-number" }),
            e4: element({ tag: "input", name: "Name on card", formAsksFor: ["card"] }),
        });
        const { call } = setUp(tab);
        await call("browser_type", { ref: "e1", text: "Lisbon", submit: true });
        await expect(call("browser_type", { ref: "e2", text: "hunter2" })).rejects.toThrow(/never type a password/);
        await expect(call("browser_type", { ref: "e3", text: "4111" })).rejects.toThrow(/card and bank details/);
        await expect(call("browser_type", { ref: "e4", text: "Luis", submit: true })).rejects.toThrow(/card details/);
        expect(tab.steps.filter((step) => step.startsWith("type"))).toEqual(["type e1 Lisbon ⏎"]);
    });

    it("takes a screenshot the model sees, and keeps it on the user's computer", async () => {
        const { call, tool, context, sandboxes } = setUp(new FakeTab());
        const output = await call("browser_take_screenshot", {});
        expect(output.data).toMatchObject({ saved: "files/browser/20261025120000-screenshot.jpg" });
        expect(
            (await sandboxes.forUser("me")).bytes.has("/home/user/files/browser/20261025120000-screenshot.jpg"),
        ).toBe(true);
        const shown = await adaptTool(tool("browser_take_screenshot"), context).execute("1", {});
        expect(shown.content.map((block) => block.type)).toEqual(["text", "image"]);
        const blind = await adaptTool(tool("browser_take_screenshot"), { ...context, seesImages: false }).execute(
            "2",
            {},
        );
        expect(blind.content.map((block) => block.type)).toEqual(["text"]);
    });

    it("finds pictures biggest first and saves one with the right extension", async () => {
        const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
        const tab = new FakeTab(
            {},
            { "https://shop.example/big": { bytes: jpeg, contentType: "image/jpeg; charset=binary" } },
        );
        const { call } = setUp(tab);
        const images = (await call("browser_find_images", {})).data as FoundImage[];
        expect(images.map((image) => image.src)).toEqual([
            "https://shop.example/big.jpg",
            "https://shop.example/small.jpg",
        ]);
        const saved = await call("browser_save_file", { url: "https://shop.example/big", name: "lisbon tram" });
        expect(saved.data).toMatchObject({ saved: "files/browser/20261025120000-lisbon-tram.jpg", type: "image/jpeg" });
        expect(saved.images?.[0]?.mimeType).toBe("image/jpeg");
    });

    it("clicks several elements of a form in one step, and stops at a refused one saying what it did", async () => {
        const tab = new FakeTab({
            e1: element({ tag: "input", type: "checkbox", name: "Nascita" }),
            e2: element({ tag: "input", type: "checkbox", name: "Famiglia" }),
            e3: element({ name: "Salva i dati e vai Avanti", submitsForm: true }),
            e4: element({ name: "In esenzione da imposta di bollo" }),
        });
        const { call } = setUp(tab);
        const output = await call("browser_click", { ref: "e1", next: ["e2", "e3"] });
        expect(tab.steps).toEqual(["click e1", "click e2", "click e3", "snapshot"]);
        expect((output.data as { clicked: string[] }).clicked).toEqual(["e1", "e2", "e3"]);
        tab.steps.length = 0;
        await expect(call("browser_click", { ref: "e1", next: ["e4", "e2"] })).rejects.toThrow(
            /browser_ask_user_to_act.*Already clicked first: e1\./,
        );
        expect(tab.steps).toEqual(["click e1"]);
    });

    it("points to a site's guide the first time it lands there, and not after reading it", async () => {
        const tab = new FakeTab({ e1: element({ name: "Avanti" }) });
        const { call } = setUp(tab);
        const first = await call("browser_open_page", { url: "https://sc.anpr.interno.it/serviziCittadino/home" });
        expect((first.data as { siteGuide?: string }).siteGuide).toMatch(/browser_read_site_guide site="anpr"/);
        const guide = await call("browser_read_site_guide", { site: "anpr" });
        const text = (guide.data as { guide: string }).guide;
        expect(text).toContain("https://spid.anpr.interno.it/rp/<provider>/anpr5");
        expect(text).toContain("Scarica autocertificazione");
        const after = await call("browser_click", { ref: "e1" });
        expect((after.data as { siteGuide?: string }).siteGuide).toBeUndefined();
        // Another site has no guide.
        const other = await call("browser_open_page", { url: "https://www.ryanair.com/" });
        expect((other.data as { siteGuide?: string }).siteGuide).toBeUndefined();
    });

    it("has a guide for booking a passport appointment, which leaves the booking click to the user", async () => {
        const { call } = setUp(new FakeTab());
        const page = await call("browser_open_page", {
            url: "https://passaportonline.poliziadistato.it/cittadino/a/sc/wizardAppuntamentoCittadino/home",
        });
        expect((page.data as { siteGuide?: string }).siteGuide).toMatch(/browser_read_site_guide site="passaporto"/);
        const guide = await call("browser_read_site_guide", { site: "passaporto" });
        const text = (guide.data as { guide: string }).guide;
        expect(text).toContain("Salva Appuntamento");
        expect(text).toContain("Motivi Ostativi");
    });

    it("saves the file a button makes the page download, as the Anagrafe does with its PDFs", async () => {
        const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
        const tab = new FakeTab({
            e1: element({ name: "Scarica autocertificazione" }),
            e2: element({ name: "Ottieni", submitsForm: true }),
            e3: element({ name: "Dichiaro di essere esente" }),
        });
        tab.downloads.e1 = { file: { name: "Autocertificazione-LUIS-BEQJA.pdf", bytes: pdf }, afterMs: 4_000 };
        const { call, sandboxes } = setUp(tab);
        const output = await call("browser_download", { ref: "e1", name: "autocertificazione residenza" });
        expect(output.data).toMatchObject({
            saved: "files/browser/20261025120000-autocertificazione-residenza.pdf",
            name: "Autocertificazione-LUIS-BEQJA.pdf",
            bytes: 4,
        });
        expect(tab.steps).toContain("click e1 wait 30000");
        const box = await sandboxes.forUser("me");
        expect(await box.readBytes("files/browser/20261025120000-autocertificazione-residenza.pdf")).toEqual(pdf);
        expect(output.guidance).toMatch(/computer_send_file/);
        // No file in time, and the clicks that are refused anyway.
        await expect(call("browser_download", { ref: "e2" })).rejects.toThrow(/No file came/);
        await expect(call("browser_download", { ref: "e3" })).rejects.toThrow(/browser_ask_user_to_act/);
    });

    it("keeps a file a plain click downloads, under the site's own name", async () => {
        const tab = new FakeTab({ e1: element({ name: "Download PDF" }) });
        tab.downloads.e1 = { file: { name: "ricevuta.pdf", bytes: new Uint8Array([1, 2]) } };
        const { call } = setUp(tab);
        const output = await call("browser_click", { ref: "e1" });
        expect((output.data as { downloaded: unknown }).downloaded).toEqual({
            saved: "files/browser/20261025120000-ricevuta.pdf",
            name: "ricevuta.pdf",
            bytes: 2,
        });
    });

    it("gives the consent signing in needs by itself", async () => {
        const tab = new FakeTab({ e1: element({ name: "ACCONSENTO", submitsForm: true }) });
        tab.address = "https://posteid.poste.it/jod-login-schema/consent.jsp";
        const { call } = setUp(tab);
        await call("browser_click", { ref: "e1" });
        expect(tab.steps).toEqual(["click e1", "snapshot"]);
    });

    it("hands a declaration to the user instead of clicking it, on the page open now", async () => {
        const tab = new FakeTab({
            e1: element({ tag: "input", type: "radio", name: "In esenzione da imposta di bollo" }),
            e2: element({ name: "Avanti", submitsForm: true }),
        });
        tab.address = "https://sc.anpr.interno.it/serviziCittadino/servizi/certificati/uso";
        const { call, views } = setUp(tab);
        await expect(call("browser_click", { ref: "e1" })).rejects.toThrow(/browser_ask_user_to_act/);
        await call("browser_click", { ref: "e2" });
        expect(tab.steps).toEqual(["click e2", "snapshot"]);
        const output = await call("browser_ask_user_to_act", {
            what: "choose why your certificate is exempt from stamp duty",
        });
        const data = output.data as { link: string; url: string };
        const code = /^\/browser\/([\w-]+)\/vnc\.html$/.exec(new URL(data.link).pathname)?.[1] ?? "";
        expect(views.find(code)?.userId).toBe("me");
        expect(data.url).toBe("https://sc.anpr.interno.it/serviziCittadino/servizi/certificati/uso");
        expect(tab.steps.some((step) => step.startsWith("goto"))).toBe(false);
        expect(output.guidance).toContain("choose why your certificate is exempt from stamp duty");
    });

    it("turns Poste ID's QR code into a link that opens the PosteID app on the user's phone", async () => {
        const tab = new FakeTab();
        tab.address = "https://posteid.poste.it/jod-login-schema/login.jsp";
        tab.transaction = { host: "posteid.poste.it", id: "c32af7109fd94056b6b4a54ad8907087", lifetimeSeconds: 120 };
        const { call } = setUp(tab);
        const output = await call("browser_ask_user_to_approve_in_app", {});
        expect(output.data).toMatchObject({
            provider: "Poste ID",
            app: "PosteID",
            link: "https://appregistry-posteid.mobile.poste.it/jod-login-schema/btcs/pid/access/v1/?tranId=c32af7109fd94056b6b4a54ad8907087",
            lifetimeSeconds: 120,
        });
        expect(output.guidance).toMatch(/about 2 minutes/);
        expect(tab.steps).toEqual([]);
        // Not on a provider's page, or on one whose app link is not known: the live view instead.
        tab.transaction = undefined;
        await expect(call("browser_ask_user_to_approve_in_app", {})).rejects.toThrow(/browser_ask_user_to_sign_in/);
    });

    it("answers a sign-in request on Poste ID's page with the app link, not the live view", async () => {
        const tab = new FakeTab();
        tab.address = "https://posteid.poste.it/jod-login-schema/login.jsp";
        tab.transaction = { host: "posteid.poste.it", id: "0a06489493e24dd1a8a749fe3c0b00f5" };
        const { call } = setUp(tab);
        const output = await call("browser_ask_user_to_sign_in", { site: "Poste ID" });
        expect((output.data as { link: string }).link).toMatch(/^https:\/\/appregistry-posteid\.mobile\.poste\.it\//);
        expect(output.guidance).toMatch(/PosteID app opens/);
    });

    it('goes on by itself once the user approved in PosteID, with no need to write "fatto"', async () => {
        const tab = new FakeTab();
        tab.address = "https://posteid.poste.it/jod-login-schema/login.jsp";
        tab.transaction = { host: "posteid.poste.it", id: "4e7e85293eab46ad9f14f330f1ece5d8", lifetimeSeconds: 120 };
        const resumed: { userId: string; note: string; since: number }[] = [];
        const { call } = setUp(tab, true, resumed);
        const output = await call("browser_ask_user_to_approve_in_app", {});
        expect(output.guidance).toMatch(/woken to go on/);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(resumed).toEqual([]);
        // The app approved it: Poste moves on to its consent page.
        tab.address = "https://posteid.poste.it/jod-login-schema/consent.jsp";
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(resumed).toHaveLength(1);
        expect(resumed[0]?.userId).toBe("me");
        expect(resumed[0]?.note).toMatch(/approved the sign-in in the PosteID app.*consent\.jsp/);
    });

    it("stops watching once the agent is at the browser again, and goes on after a consent in the live view", async () => {
        const tab = new FakeTab({ e1: element({ name: "Avanti" }) });
        tab.address = "https://posteid.poste.it/jod-login-schema/login.jsp";
        tab.transaction = { host: "posteid.poste.it", id: "4e7e85293eab46ad9f14f330f1ece5d8" };
        const resumed: { userId: string; note: string; since: number }[] = [];
        const { call } = setUp(tab, true, resumed);
        await call("browser_ask_user_to_approve_in_app", {});
        // The user said "fatto" and the agent went on itself: its own steps must not wake it again.
        await call("browser_read_page", {});
        tab.address = "https://posteid.poste.it/jod-login-schema/consent.jsp";
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(resumed).toEqual([]);
        // The consent, handed over in the live view: going on once the page leaves it.
        await call("browser_ask_user_to_act", { what: "allow Poste to pass your tax code to the Anagrafe" });
        tab.address = "https://sc.anpr.interno.it/serviziCittadino/privacy";
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(resumed).toHaveLength(1);
        expect(resumed[0]?.note).toMatch(/allow Poste to pass your tax code/);
    });

    it("in a background job, sends the PosteID link itself and returns once the user approved", async () => {
        const tab = new FakeTab();
        tab.address = "https://posteid.poste.it/jod-login-schema/login.jsp";
        tab.transaction = { host: "posteid.poste.it", id: "4e7e85293eab46ad9f14f330f1ece5d8", lifetimeSeconds: 120 };
        const resumed: { userId: string; note: string; since: number }[] = [];
        const { tool, context } = setUp(tab, true, resumed);
        const said: string[] = [];
        const job = { ...context, say: async (text: string) => void said.push(text) };
        const waiting = tool("browser_ask_user_to_approve_in_app").execute({ message: "Approve here:" } as never, job);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(said).toEqual([
            "Approve here: https://appregistry-posteid.mobile.poste.it/jod-login-schema/btcs/pid/access/v1/?tranId=4e7e85293eab46ad9f14f330f1ece5d8",
        ]);
        tab.address = "https://posteid.poste.it/jod-login-schema/consent.jsp";
        const output = await waiting;
        expect(output.data).toMatchObject({ approved: true });
        expect(output.guidance).toMatch(/go on with the job/);
        // The job goes on itself: nothing wakes the chat.
        expect(resumed).toEqual([]);
    });

    it("in a background job, hands a declaration over and waits, and says so when the page never moved", async () => {
        const tab = new FakeTab();
        tab.address = "https://passaportonline.poliziadistato.it/cittadino/a/sc/wizardAppuntamentoCittadino/altreInfo";
        const { tool, context } = setUp(tab, true, []);
        const said: string[] = [];
        const stop = new AbortController();
        const job = { ...context, say: async (text: string) => void said.push(text), signal: stop.signal };
        const waiting = tool("browser_ask_user_to_act").execute(
            { what: "answer the last two questions" } as never,
            job,
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(said[0]).toMatch(
            /^Your turn, it's your choice: answer the last two questions\. .*https:\/\/conscious\.example\/browser\//,
        );
        stop.abort();
        const output = await waiting;
        expect(output.data).toMatchObject({ done: false });
    });

    it("leaves the chat only the site guides: work in the browser runs as a background task", () => {
        const { tool } = setUp(new FakeTab());
        expect(tool("browser_read_site_guide").backgroundOnly).toBeFalsy();
        for (const name of [
            "browser_open_page",
            "browser_click",
            "browser_select_option",
            "browser_ask_user_to_approve_in_app",
        ]) {
            expect(tool(name).backgroundOnly).toBe(true);
        }
    });

    it("builds app links only for known providers and well-formed transactions", () => {
        expect(appApproval({ host: "posteid.poste.it", id: "abc12345" })?.lifetimeSeconds).toBe(120);
        expect(appApproval({ host: "evil-posteid.poste.it.example", id: "abc12345" })).toBeUndefined();
        expect(appApproval({ host: "loginspid.aruba.it", id: "abc12345" })).toBeUndefined();
        expect(appApproval({ host: "posteid.poste.it", id: "x&next=https://evil" })).toBeUndefined();
    });

    it("asks for a SPID sign-in on the provider's page already open, without leaving it", async () => {
        const tab = new FakeTab();
        tab.address = "https://posteid.poste.it/jod-login-schema/login.jsp";
        const { call } = setUp(tab);
        const output = await call("browser_ask_user_to_sign_in", { site: "Poste ID" });
        expect((output.data as { link: string }).link).toMatch(/^https:\/\/conscious\.example\/browser\//);
        expect(tab.steps).toEqual([]);
        await expect(call("browser_ask_user_to_sign_in", { site: "X", url: "posteid.poste.it" })).rejects.toThrow(
            /https:\/\//,
        );
    });

    it("gets to the SPID provider itself on an office it has a guide for, instead of handing over the office's page", async () => {
        const tab = new FakeTab();
        const { call } = setUp(tab);
        await expect(
            call("browser_ask_user_to_sign_in", {
                site: "Agenda Passaporto",
                url: "https://passaportonline.poliziadistato.it/cittadino/n/sc/loginCittadino",
            }),
        ).rejects.toThrow(/browser_open_page.*site_guide site="passaporto".*browser_ask_user_to_approve_in_app/);
        expect(tab.steps).toEqual([]);
    });

    it("asks the user to sign in through a private link to the browser, on the sign-in page", async () => {
        const tab = new FakeTab();
        const { call, views } = setUp(tab);
        const output = await call("browser_ask_user_to_sign_in", {
            url: "https://www.ryanair.com/login",
            site: "Ryanair",
        });
        const link = new URL((output.data as { link: string }).link);
        expect(tab.steps).toContain("goto https://www.ryanair.com/login");
        expect(link.origin).toBe("https://conscious.example");
        const code = /^\/browser\/([\w-]+)\/vnc\.html$/.exec(link.pathname)?.[1] ?? "";
        expect(views.find(code)?.userId).toBe("me");
        expect(link.searchParams.get("path")).toBe(`browser/${code}/websockify`);
        expect(link.searchParams.get("password")).toBe("pw");
        expect(output.guidance).toMatch(/never send it anywhere else/i);
    });
});

describe("the live view relay", () => {
    const servers: Server[] = [];
    afterEach(async () => {
        await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
    });
    const listen = async (server: Server) => {
        servers.push(server);
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        return (server.address() as AddressInfo).port;
    };

    it("serves the page and relays the socket only with a live code, adding the token on the way", async () => {
        // Stands in for the browser computer's noVNC: it answers only callers with the token.
        const seen: string[] = [];
        const remote = createServer((request, response) => {
            seen.push(`${request.url} ${request.headers["e2b-traffic-access-token"]}`);
            if (request.headers["e2b-traffic-access-token"] !== "secret") return response.writeHead(403).end();
            response.writeHead(200, { "content-type": "text/html" }).end("<title>noVNC</title>");
        });
        const echo = new WebSocketServer({ noServer: true });
        remote.on("upgrade", (request, socket, head) => {
            if (request.headers["e2b-traffic-access-token"] !== "secret") return socket.destroy();
            echo.handleUpgrade(request, socket, head, (ws) => ws.on("message", (data) => ws.send(`echo:${data}`)));
        });
        const remotePort = await listen(remote);

        let clock = 0;
        const views = new LiveViews("https://conscious.example", () => clock);
        const serve = serveLiveView(views);
        const relay = relayLiveView(views);
        const front = createServer((request, response) => {
            if (!serve(request, response)) response.writeHead(404).end();
        });
        front.on("upgrade", (request, socket, head) => {
            if (!relay(request, socket, head)) socket.destroy();
        });
        const frontPort = await listen(front);
        const { link } = views.open("me", {
            origin: `http://127.0.0.1:${remotePort}`,
            headers: { "e2b-traffic-access-token": "secret" },
            password: "pw",
        });
        const path = new URL(link).pathname;

        const page = await fetch(`http://127.0.0.1:${frontPort}${path}`);
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("noVNC");
        expect(page.headers.get("referrer-policy")).toBe("no-referrer");
        expect(seen).toEqual(["/vnc.html secret"]);

        const socket = new WebSocket(`ws://127.0.0.1:${frontPort}${path.replace("vnc.html", "websockify")}`);
        const reply = await new Promise<string>((resolve, reject) => {
            socket.on("open", () => socket.send("hello"));
            socket.on("message", (data) => resolve(String(data)));
            socket.on("error", reject);
        });
        expect(reply).toBe("echo:hello");
        socket.close();

        expect((await fetch(`http://127.0.0.1:${frontPort}/browser/${"x".repeat(32)}/vnc.html`)).status).toBe(410);
        clock += 16 * 60_000;
        expect((await fetch(`http://127.0.0.1:${frontPort}${path}`)).status).toBe(410);
        expect((await fetch(`http://127.0.0.1:${frontPort}/elsewhere`)).status).toBe(404);
    });

    it("closes the old link when the same user opens a new one", () => {
        const views = new LiveViews("https://conscious.example", () => 0);
        const target = { origin: "https://6080-x.e2b.app", headers: {}, password: "pw" };
        const first = new URL(views.open("me", target).link).pathname.split("/")[2] ?? "";
        const second = new URL(views.open("me", target).link).pathname.split("/")[2] ?? "";
        expect(views.find(first)).toBeUndefined();
        expect(views.find(second)?.userId).toBe("me");
    });
});
