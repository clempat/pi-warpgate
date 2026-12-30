// The Warpgate plugin on the server: the account kind's settings and saved sign-in (the password in Pi's vault), the
// loop that lists Warpgate's pending session approvals and ticket requests and raises each one as a request in Pi's
// Inbox (`patout.warpgate.approval`; the person answers there and the loop applies the answer to Warpgate's admin
// API), and the account's ticket methods (`takeTickets`, `releaseTickets`) that the agents' `request-ticket` tool
// calls once the person approved its ask (`patout.warpgate.ticket`): Warpgate is asked for the ticket as the
// requester user, the saved admin user approves it, and the ticket is activated into a 0600 ssh config of the session.
//
// The admin API takes an API token (`X-Warpgate-Token`): the plugin makes its own from the saved user name and
// password (label "Pi Roam") and keeps it in memory. A reverse proxy in front of Warpgate may refuse cookie sessions
// from the hosts Pi runs on; a request bearing the user's token is that user's own. The password lives in Pi's vault
// under the seeded account thing (Secrets), never in its state. What the account kind shares with the loop is one
// file, `~/.local/share/pi-warpgate/account.json` (0600): the address, settings and user name, the vault token (no
// secret by itself) and the last status line shown in Settings.

import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { constant, contribute, defineFacet, invalid, type RequestId } from "@earendil-works/pi-roam/v1";
import {
	OneThing,
	RequestOutcomeOf,
	raiseAsServer,
	ServerRuntime,
	serveRequestTypes,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { Secrets, valueDamaged, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import {
	AccountKind,
	APPROVAL_LIFETIME_MS,
	type ApprovalInputData,
	type TargetsListedData,
	type TicketsReleasedData,
	type TicketsTakenData,
	WarpgateApproval,
	WarpgateTicket,
} from "./contract.ts";
import { warpgatePlugin } from "./plugin.ts";
import {
	durationWords,
	isSessionDescription,
	issueTickets,
	listTargets,
	REFUSED_REASON,
	releaseTickets,
	type SshSettings,
	sessionKey,
	type TicketApi,
	TicketError,
	ticketDescription,
} from "./tickets.ts";

/** The default SSH port Warpgate listens on. */
const DEFAULT_SSH_PORT = "2222";
/** The default ssh files, under the user's home folder. */
const DEFAULT_SSH_IDENTITY = "~/.ssh/id_ed25519";
const DEFAULT_KNOWN_HOSTS = "~/.ssh/known_hosts";
/** The default file holding the requester user's Warpgate API token. */
const DEFAULT_TOKEN_FILE = "~/.ssh/warpgate_api_token";
/** How often the loop reads Warpgate's pending lists (also the pace of checking Pi answers). */
const POLL_MS = 4_000;
/** After a failure: the first wait, then doubling to the longest. */
const RETRY_FIRST_MS = 30_000;
const RETRY_LAST_MS = 900_000;
/** Warpgate's API paths. */
const LOGIN = "/@warpgate/api/auth/login";
const INFO = "/@warpgate/api/info";
const API_TOKENS = "/@warpgate/api/profile/api-tokens";
const APPROVALS = "/@warpgate/admin/api/session-approvals";
const TICKET_REQUESTS = "/@warpgate/admin/api/ticket-requests";
const SESSION_COOKIE = "warpgate-http-session";
/** The header the admin API (and the ticket API) takes a user's API token in. */
const TOKEN_HEADER = "X-Warpgate-Token";
/** The label of the API tokens this plugin makes for the saved user; older ones of that label are dropped. */
const TOKEN_LABEL = "Pi Roam";
/** The longest a token the plugin makes lives: a year (Warpgate's max_api_token_duration_seconds may be shorter). */
const TOKEN_LIFE_MS = 365 * 24 * 60 * 60 * 1000;
/** How long one HTTP call may take. */
const CALL_TIMEOUT_MS = 15_000;
/** The most characters of a ticket's description the request keeps (the rest is cut with an ellipsis). */
const DESCRIPTION_MAX = 400;
/** How many Pi requests the loop tries for one pending item before waiting for the next poll. */
const RAISE_TRIES = 6;

// ---------------------------------------------------------------------------------------------------------------
// The account file shared by the Settings part and the sync loop.

type SavedAccount = {
	/** Warpgate's base URL, no trailing slash; "" until the address is set. */
	readonly url: string;
	/** The Warpgate user name. */
	readonly username: string;
	/** The token of the password in Pi's vault (not a secret by itself). */
	readonly token: string;
	/** The SSH host and port of a ticket's ssh config; "" keeps the address's host and Warpgate's port 2222. */
	readonly sshHost: string;
	readonly sshPort: string;
	/** The ssh identity file and known_hosts file a ticket's ssh config names; "" keeps the defaults. */
	readonly sshIdentity: string;
	readonly knownHosts: string;
	/** The file holding the requester user's Warpgate API token; "" keeps the default. */
	readonly tokenFile: string;
	/** The last status line shown in Settings. */
	readonly status: string;
};

const EMPTY_ACCOUNT: SavedAccount = {
	url: "",
	username: "",
	token: "",
	sshHost: "",
	sshPort: "",
	sshIdentity: "",
	knownHosts: "",
	tokenFile: "",
	status: "",
};

function stateDir(): string {
	return join(homedir(), ".local", "share", "pi-warpgate");
}

function accountFile(): string {
	return join(stateDir(), "account.json");
}

/** The saved account, the empty one when nothing was saved yet. */
function readAccount(): SavedAccount {
	try {
		const raw = JSON.parse(readFileSync(accountFile(), "utf8")) as Partial<Record<keyof SavedAccount, unknown>>;
		const textOf = (key: keyof SavedAccount): string => (typeof raw[key] === "string" ? (raw[key] as string) : "");
		return {
			url: textOf("url").replace(/\/+$/, ""),
			username: textOf("username"),
			token: textOf("token"),
			sshHost: textOf("sshHost"),
			sshPort: textOf("sshPort"),
			sshIdentity: textOf("sshIdentity"),
			knownHosts: textOf("knownHosts"),
			tokenFile: textOf("tokenFile"),
			status: textOf("status"),
		};
	} catch {
		return EMPTY_ACCOUNT;
	}
}

/** Writes the account file atomically, mode 0600 (the folder 0700). */
function writeAccount(account: SavedAccount): void {
	mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
	const temporary = `${accountFile()}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(account, null, "\t")}\n`, { mode: 0o600 });
	renameSync(temporary, accountFile());
}

/** The last line written to the status, so an unchanged one is not rewritten every poll. */
let lastNote = "";

/** Records a line for Settings. Never called with a secret or a request body. */
function note(line: string): void {
	const clean = line.replace(/\s+/g, " ").trim().slice(0, 400);
	if (clean === lastNote) return;
	lastNote = clean;
	try {
		const account = readAccount();
		const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
		writeAccount({ ...account, status: `${stamp} ${clean}` });
	} catch {
		// The status is a convenience; a failure to write it changes nothing.
	}
}

/** Expands a leading `~/` to the user's home folder. */
function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}

/** The host of a URL, or "" when the text is not one. */
function hostOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
}

/** The ssh settings a ticket's config names, from the saved settings and their defaults. */
function sshSettingsOf(account: SavedAccount): SshSettings {
	const host = account.sshHost !== "" ? account.sshHost : hostOf(account.url);
	return {
		host,
		port: account.sshPort !== "" ? account.sshPort : DEFAULT_SSH_PORT,
		hostKeyAlias: host,
		knownHosts: expandHome(account.knownHosts !== "" ? account.knownHosts : DEFAULT_KNOWN_HOSTS),
		identity: expandHome(account.sshIdentity !== "" ? account.sshIdentity : DEFAULT_SSH_IDENTITY),
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Warpgate's admin API: an API token made from the saved user name and password; the two pending lists; the decisions.

/** One pending session approval as Warpgate lists it. */
type PendingSession = {
	readonly kind: "session";
	readonly id: string;
	readonly target: string;
	readonly started: string;
	readonly username: string;
	readonly protocol: string;
	readonly address: string;
};

/** One pending ticket request as Warpgate lists it. */
type PendingTicket = {
	readonly kind: "ticket";
	readonly id: string;
	readonly target: string;
	readonly username: string;
	/** The requested duration in seconds, or `null` when no duration is asked. */
	readonly duration: number | null;
	readonly description: string;
};

type Pending = PendingSession | PendingTicket;

/** A failure of the Warpgate client, with a message safe to show in Settings and in the journal. */
class WarpgateError extends Error {
	/** The HTTP status, when Warpgate answered one. */
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.status = status;
	}
}

function property(value: unknown, name: string): unknown {
	return typeof value === "object" && value !== null && name in value
		? (value as Record<string, unknown>)[name]
		: undefined;
}

function text(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number") return String(value);
	return "";
}

function parseSessions(data: unknown): PendingSession[] {
	if (!Array.isArray(data)) throw new WarpgateError("the session approval list is not a list");
	const list: PendingSession[] = [];
	for (const item of data) {
		const id = text(property(item, "id"));
		const target = text(property(item, "target"));
		const username = text(property(item, "username"));
		if (id === "" || target === "" || username === "") continue;
		list.push({
			kind: "session",
			id,
			target,
			started: text(property(item, "started")),
			username,
			protocol: text(property(item, "protocol")),
			address: text(property(item, "address")),
		});
	}
	return list;
}

function parseTickets(data: unknown): PendingTicket[] {
	if (!Array.isArray(data)) throw new WarpgateError("the ticket request list is not a list");
	const list: PendingTicket[] = [];
	for (const item of data) {
		const id = text(property(item, "id"));
		const target = text(property(item, "target_name"));
		const username = text(property(item, "username"));
		if (id === "" || target === "" || username === "") continue;
		const asked = property(item, "requested_duration_seconds");
		list.push({
			kind: "ticket",
			id,
			target,
			username,
			duration: typeof asked === "number" ? Math.max(0, Math.trunc(asked)) : null,
			description: text(property(item, "description")),
		});
	}
	return list;
}

/** The session cookie's name and value of a response, when it set one. */
function issuedCookie(response: Response): string | undefined {
	const values = response.headers.getSetCookie?.() ?? [];
	for (const value of values) {
		const pair = value.split(";", 1)[0]?.trim() ?? "";
		if (pair.startsWith(`${SESSION_COOKIE}=`)) return pair;
	}
	return undefined;
}

/*
 * The admin API client: the admin API takes the saved user's API token (X-Warpgate-Token), which the plugin makes
 * from the saved user name and password at its first call (and again when the token stops working). A reverse proxy
 * in front of Warpgate may refuse cookie sessions from the hosts Pi runs on; a request bearing the user's token is
 * that user's own.
 */
class WarpgateClient {
	readonly base: string;
	readonly username: string;
	readonly password: string;
	#token: string | undefined;

	constructor(base: string, username: string, password: string) {
		this.base = base;
		this.username = username;
		this.password = password;
	}

	async #send(
		method: string,
		path: string,
		body: object | undefined,
		auth: { readonly cookie?: string; readonly token?: string },
	): Promise<Response> {
		try {
			return await fetch(`${this.base}${path}`, {
				method,
				headers: {
					...(body === undefined ? {} : { "content-type": "application/json" }),
					...(auth.cookie === undefined ? {} : { cookie: auth.cookie }),
					...(auth.token === undefined ? {} : { [TOKEN_HEADER]: auth.token }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: "manual",
				signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
			});
		} catch (error) {
			const why = error instanceof Error ? error.name : "failed";
			throw new WarpgateError(`${method} ${path.split("?")[0]} : ${why}`);
		}
	}

	/** The session cookie from the saved user name and password (only to make and drop API tokens). */
	async #signIn(): Promise<string> {
		const response = await this.#send("POST", LOGIN, { username: this.username, password: this.password }, {});
		const cookie = issuedCookie(response);
		await response.arrayBuffer().catch(() => undefined);
		if (response.status !== 201 || cookie === undefined) {
			throw new WarpgateError(`sign-in refused for ${this.username} (${response.status})`);
		}
		return cookie;
	}

	/**
	 * Makes this plugin's API token for the saved user: older tokens of the plugin's label are dropped first; the
	 * lifetime is a year, or the shorter Warpgate allows (`max_api_token_duration_seconds`).
	 */
	async #makeToken(): Promise<string> {
		const cookie = await this.#signIn();
		const info = await this.#send("GET", INFO, undefined, { cookie });
		let maxMs: number | undefined;
		if (info.status === 200) {
			try {
				const max = property(await info.json(), "max_api_token_duration_seconds");
				if (typeof max === "number" && max > 0) maxMs = max * 1000;
			} catch {
				// The limit is optional: the token then lives a year.
			}
		} else {
			await info.arrayBuffer().catch(() => undefined);
		}
		const list = await this.#send("GET", API_TOKENS, undefined, { cookie });
		if (list.status === 200) {
			try {
				const tokens = (await list.json()) as unknown;
				if (Array.isArray(tokens)) {
					for (const entry of tokens) {
						if (property(entry, "label") !== TOKEN_LABEL) continue;
						const id = property(entry, "id");
						if (typeof id !== "string") continue;
						const gone = await this.#send("DELETE", `${API_TOKENS}/${encodeURIComponent(id)}`, undefined, {
							cookie,
						});
						await gone.arrayBuffer().catch(() => undefined);
					}
				}
			} catch {
				// An unreadable list leaves older tokens: they expire, and a new one still works.
			}
		} else {
			await list.arrayBuffer().catch(() => undefined);
		}
		const life = Math.max(60_000, Math.min(TOKEN_LIFE_MS, maxMs ?? TOKEN_LIFE_MS) - 60_000);
		const expiry = new Date(Date.now() + life).toISOString();
		const made = await this.#send("POST", API_TOKENS, { label: TOKEN_LABEL, expiry }, { cookie });
		let secret: string | undefined;
		if (made.status === 201) {
			try {
				const value = property(await made.json(), "secret");
				if (typeof value === "string" && value !== "") secret = value;
			} catch {
				secret = undefined;
			}
		} else {
			await made.arrayBuffer().catch(() => undefined);
		}
		if (secret === undefined) throw new WarpgateError(`API token refused for ${this.username} (${made.status})`);
		note(`API token created for ${this.username}`);
		return secret;
	}

	/** A call with the plugin's API token; a 401 makes a new token once and retries. */
	async #call(method: string, path: string, body?: object): Promise<Response> {
		if (this.#token === undefined) this.#token = await this.#makeToken();
		let response = await this.#send(method, path, body, { token: this.#token });
		if (response.status === 401) {
			await response.arrayBuffer().catch(() => undefined);
			this.#token = await this.#makeToken();
			response = await this.#send(method, path, body, { token: this.#token });
		}
		return response;
	}

	async #list(path: string, parse: (data: unknown) => Pending[]): Promise<Pending[]> {
		const response = await this.#call("GET", path);
		if (response.status !== 200) {
			const name = path.split("/").pop()?.split("?")[0] ?? path;
			const said = (await response.text().catch(() => ""))
				.replace(/\s+/g, " ")
				.trim()
				.replace(/<(\/?)[a-z][^>]*>/gi, "")
				.slice(0, 120);
			throw new WarpgateError(
				`reading ${name}: ${response.status}${said === "" ? "" : ` (${said})`}`,
				response.status,
			);
		}
		let data: unknown;
		try {
			data = await response.json();
		} catch {
			throw new WarpgateError("unreadable answer from Warpgate");
		}
		return parse(data);
	}

	/**
	 * Every pending session approval and ticket request. A 403 on one list is reported apart and the other list
	 * still read: the saved Warpgate user may hold one permission and not the other, and tickets keep working.
	 */
	async pending(): Promise<{ readonly items: Pending[]; readonly refusals: string[] }> {
		const items: Pending[] = [];
		const refusals: string[] = [];
		const lists: readonly (readonly [string, (data: unknown) => Pending[]])[] = [
			[APPROVALS, parseSessions],
			[`${TICKET_REQUESTS}?status=Pending`, parseTickets],
		];
		for (const [path, parse] of lists) {
			try {
				items.push(...(await this.#list(path, parse)));
			} catch (error) {
				if (error instanceof WarpgateError && error.status === 403) refusals.push(error.message);
				else throw error;
			}
		}
		return { items, refusals };
	}

	/** The saved user's admin permissions, by name, as /@warpgate/api/info reports them; for a 403's status line. */
	async adminPermissions(): Promise<string> {
		try {
			const response = await this.#call("GET", INFO);
			if (response.status !== 200) return `status ${response.status}`;
			const perms = property(await response.json(), "admin_permissions");
			if (typeof perms !== "object" || perms === null) return "unreadable";
			const on = Object.entries(perms as Record<string, unknown>)
				.filter(([, value]) => value === true)
				.map(([name]) => name);
			return on.length === 0 ? "none" : on.join(", ");
		} catch {
			return "illisibles";
		}
	}

	/** Approves one pending ticket request as the saved user; "gone" when Warpgate no longer has it pending. */
	approveTicket(id: string): Promise<"applied" | "gone"> {
		return this.#decideTicket(id, true);
	}

	/** Refuses one pending ticket request with `reason`; "gone" when Warpgate no longer has it pending. */
	denyTicket(id: string, reason: string): Promise<"applied" | "gone"> {
		return this.#decideTicket(id, false, reason);
	}

	async #decideTicket(id: string, approve: boolean, reason?: string): Promise<"applied" | "gone"> {
		const path = `${TICKET_REQUESTS}/${encodeURIComponent(id)}/${approve ? "approve" : "deny"}`;
		const response = await this.#call("POST", path, approve ? undefined : { reason: reason ?? REFUSED_REASON });
		await response.arrayBuffer().catch(() => undefined);
		if (response.status === 200) return "applied";
		if (response.status === 404) return "gone";
		throw new WarpgateError(`decision on the ticket: ${response.status}`);
	}

	/** Applies a decision. Answers true when Warpgate applied it, false when the request was no longer pending. */
	async decide(item: Pending, approve: boolean): Promise<boolean> {
		if (item.kind === "ticket") return (await this.#decideTicket(item.id, approve)) === "applied";
		const id = encodeURIComponent(item.id);
		// Warpgate's only scope this plugin ever grants: Once (Target and AllTargets would cache the approval).
		const body = approve ? { target: item.target, scope: "Once" } : { target: item.target };
		const response = await this.#call("POST", `${APPROVALS}/${id}/${approve ? "approve" : "reject"}`, body);
		await response.arrayBuffer().catch(() => undefined);
		if (response.status === 200) return true;
		if (response.status === 404) return false;
		throw new WarpgateError(`decision on the session: ${response.status}`);
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The Warpgate client and a session's ticket files.

// The vault password, kept for the token it belongs to (read at most once per change).
let passwordCache: { readonly token: string; readonly value: string } | undefined;
// The Warpgate client, kept while the account stays the same (one token, not one per call).
let clientCache: { readonly key: string; readonly client: WarpgateClient } | undefined;

function clientFor(url: string, username: string, secret: string): WarpgateClient {
	const key = `${url}
${username}
${secret}`;
	if (clientCache?.key !== key) clientCache = { key, client: new WarpgateClient(url, username, secret) };
	return clientCache.client;
}

/** Where one session's tickets live on This device: its ssh configs and ticket ids, owner-only. */
function ticketFolder(session: string): string {
	return join(stateDir(), "tickets", session);
}

/** Writes one of a session's ticket files with mode 0600, making the folder 0700. */
function writeTicketFile(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, text, { mode: 0o600 });
	chmodSync(path, 0o600);
}

/** A ticket file's text, or undefined when it is missing. */
function readTicketFile(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/** Removes a ticket file; a missing one is fine. */
function removeTicketFile(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// Already gone.
	}
}

/** The targets a session holds a ticket id for. */
function ticketTargetsIn(folder: string): string[] {
	try {
		return readdirSync(folder)
			.filter((name) => name.endsWith(".ticket_id"))
			.map((name) => name.slice(0, -".ticket_id".length));
	} catch {
		return [];
	}
}

/** The requester user's side of Warpgate's ticket API: their API token from its file, sent as X-Warpgate-Token. */
function ticketApi(account: SavedAccount): TicketApi {
	if (account.url === "") {
		throw invalid("args", "Warpgate: no Warpgate address is saved; set it in the account's settings.");
	}
	const file = expandHome(account.tokenFile !== "" ? account.tokenFile : DEFAULT_TOKEN_FILE);
	let token: string;
	try {
		token = readFileSync(file, "utf8").trim();
	} catch {
		throw invalid(
			"args",
			`Warpgate: the requester's API token is not readable at ${file}. Set its file in the account's settings.`,
		);
	}
	if (token === "") throw invalid("args", `Warpgate: the requester's API token at ${file} is empty.`);
	return { base: account.url, token, fetch };
}

// ---------------------------------------------------------------------------------------------------------------
// Turning a pending item into a Pi request.

/** A stable key of one pending Warpgate item, the same across polls. */
function warpgateKey(item: Pending): string {
	return item.kind === "session" ? `session:${item.id}:${item.target}:${item.started}` : `ticket:${item.id}`;
}

/** The ticket requester's words, whitespace folded and cut to the bound. */
function foldedDescription(description: string): string {
	const folded = description.replace(/\s+/g, " ").trim();
	return folded.length > DESCRIPTION_MAX ? `${folded.slice(0, DESCRIPTION_MAX - 1)}…` : folded;
}

function approvalInput(item: Pending): ApprovalInputData {
	if (item.kind === "session") {
		return {
			kind: "session",
			username: item.username,
			target: item.target,
			protocol: item.protocol,
			address: item.address,
			duration: "",
			description: "",
		};
	}
	return {
		kind: "ticket",
		username: item.username,
		target: item.target,
		protocol: "",
		address: "",
		duration: item.duration === null ? "unlimited" : durationWords(item.duration),
		description: foldedDescription(item.description),
	};
}

function approvalWhy(item: Pending): string {
	return item.kind === "session"
		? `Warpgate asks for your approval: ${item.username} wants to open a session to ${item.target}.`
		: `Warpgate asks for your approval: ${item.username} asks for a ticket to ${item.target}.`;
}

/** What the Inbox calls an item when reporting a decision. */
function itemWords(item: Pending): string {
	return `${item.kind === "session" ? "session" : "ticket"} ${item.username} → ${item.target}`;
}

// ---------------------------------------------------------------------------------------------------------------
// The server facet.

export default defineFacet((host, facet) => {
	serveRequestTypes(facet, [WarpgateApproval, WarpgateTicket]);

	// The account kind: its state reads the shared file; saving the sign-in writes the vault and the file.
	thingServer(host, AccountKind, {
		implement: ({ thing }) => ({
			url: () => constant(readAccount().url),
			username: () => constant(readAccount().username),
			hasPassword: () => constant(readAccount().token !== ""),
			sshHost: () => constant(readAccount().sshHost),
			sshPort: () => constant(readAccount().sshPort),
			sshIdentity: () => constant(readAccount().sshIdentity),
			knownHosts: () => constant(readAccount().knownHosts),
			tokenFile: () => constant(readAccount().tokenFile),
			status: () => constant(readAccount().status),
			setSettings: async ({ url, sshHost, sshPort, sshIdentity, knownHosts, tokenFile }) => {
				writeAccount({
					...readAccount(),
					url: url.trim().replace(/\/+$/, ""),
					sshHost: sshHost.trim(),
					sshPort: sshPort.trim(),
					sshIdentity: sshIdentity.trim(),
					knownHosts: knownHosts.trim(),
					tokenFile: tokenFile.trim(),
				});
				passwordCache = undefined;
				clientCache = undefined;
				lastNote = "";
				note("settings saved");
				return null;
			},
			setCredentials: async ({ username, password }, ctx) => {
				const secrets = await ctx.get(Secrets, {});
				const bytes = new TextEncoder().encode(password);
				let token: string;
				try {
					token = await secrets.put({ thing, value: bytes }, ctx);
				} finally {
					bytes.fill(0);
				}
				writeAccount({ ...readAccount(), username, token, status: "" });
				await secrets.keepOnly({ thing, tokens: [token] }, ctx);
				lastNote = "";
				note("sign-in saved");
				return null;
			},
			forget: async (ctx) => {
				const secrets = await ctx.get(Secrets, {});
				await secrets.keepOnly({ thing }, ctx);
				writeAccount({ ...readAccount(), username: "", token: "", status: "" });
				lastNote = "";
				return null;
			},
			/** The targets the requester user may ask a ticket for, as Warpgate lists them. */
			listTargets: async (): Promise<TargetsListedData> => {
				try {
					return { targets: await listTargets(ticketApi(readAccount())) };
				} catch (error) {
					if (error instanceof TicketError) throw invalid("args", `Warpgate: ${error.message}.`);
					throw error;
				}
			},
			/** The person approved the ask: request, approve and activate the tickets in Warpgate, into the session's folder. */
			takeTickets: async ({ targets, durationSeconds, reason }, ctx): Promise<TicketsTakenData> => {
				const account = readAccount();
				if (account.username === "" || account.token === "") {
					throw invalid(
						"args",
						"Warpgate: no sign-in is saved yet. Save the Warpgate user name and password in the account's settings first.",
					);
				}
				const session = ctx.principal?.kind === "worker" ? String(ctx.principal.session) : undefined;
				if (session === undefined) throw invalid("args", "Warpgate: only a session's agents can request tickets.");
				const secrets = await ctx.get(Secrets, {});
				const password = await withSecret(
					secrets,
					{ thing, token: account.token },
					(bytes) => new TextDecoder().decode(bytes),
					ctx,
				);
				const client = clientFor(account.url, account.username, password);
				const issued = await issueTickets(
					{
						api: ticketApi(account),
						approve: (id) => client.approveTicket(id),
						deny: (id, why) => client.denyTicket(id, why),
						folder: ticketFolder(session),
						writeFile: writeTicketFile,
						ssh: sshSettingsOf(account),
					},
					{
						targets: [...new Set(targets)],
						durationSeconds,
						description: ticketDescription(sessionKey(session), reason),
					},
				);
				return {
					tickets: issued.tickets.map((ticket) => ({ ...ticket })),
					problems: issued.problems.map((problem) => ({ ...problem })),
				};
			},
			/** Deletes the calling session's tickets (all of them when no targets are named) and their ssh configs. */
			releaseTickets: async ({ targets }, ctx): Promise<TicketsReleasedData> => {
				const account = readAccount();
				const session = ctx.principal?.kind === "worker" ? String(ctx.principal.session) : undefined;
				if (session === undefined) throw invalid("args", "Warpgate: only a session's agents can release tickets.");
				const folder = ticketFolder(session);
				const wanted = targets === undefined ? ticketTargetsIn(folder) : [...new Set(targets)];
				if (wanted.length === 0) return { released: [], problems: [] };
				const released = await releaseTickets(
					{ api: ticketApi(account), folder, readFile: readTicketFile, removeFile: removeTicketFile },
					wanted,
				);
				return {
					released: [...released.released],
					problems: released.problems.map((problem) => ({ ...problem })),
				};
			},
		}),
	});

	contribute(host, warpgatePlugin.id("sync"), (self) => {
		const runtime = self.registry(ServerRuntime);
		// The Pi requests this process raised, by Warpgate item key.
		const tracked = new Map<string, { readonly request: RequestId; readonly item: Pending }>();
		// Keys whose decision Warpgate already received (its pending list may lag behind the decision).
		const applied = new Set<string>();
		// Which numbered Pi request each Warpgate key is on (a lapsed request is replaced under the next key).
		const attempts = new Map<string, number>();
		/** The password of the saved sign-in, from Pi's vault. */
		const passwordOf = async (root: Parameters<Parameters<ServerRuntime["host"]["root"]>[0]>[0]) => {
			const account = readAccount();
			if (account.url === "" || account.username === "" || account.token === "") return undefined;
			if (passwordCache?.token === account.token) return { account, value: passwordCache.value };
			const thing = (await root.get(OneThing, { kind: AccountKind.name })).thing.value;
			if (thing === "") return undefined;
			let value: string;
			try {
				const secrets = await root.get(Secrets, {});
				value = await withSecret(
					secrets,
					{ thing, token: account.token },
					(bytes) => new TextDecoder().decode(bytes),
					root,
				);
			} catch (error) {
				throw new WarpgateError(
					valueDamaged(error)
						? "password unreadable in the vault"
						: valueUnavailable(error)
							? "password missing from the vault: save it in the settings"
							: "vault unavailable",
				);
			}
			passwordCache = { token: account.token, value };
			return { account, value };
		};

		/** One pass: read Warpgate's pending lists, raise what is new, apply the answers given in the Inbox. */
		const sync = async (root: Parameters<Parameters<ServerRuntime["host"]["root"]>[0]>[0]): Promise<void> => {
			const saved = await passwordOf(root);
			if (saved === undefined) return;
			const client = clientFor(saved.account.url, saved.account.username, saved.value);
			const { items: pending, refusals } = await client.pending();
			if (refusals.length > 0) {
				const perms = await client.adminPermissions();
				note(`missing permissions for ${refusals.join("; ")} (permissions of ${saved.account.username}: ${perms})`);
			}
			// A ticket request a Pi session's own tool raised is answered by that session's call, not mirrored here.
			const mirrored = pending.filter((item) => item.kind !== "ticket" || !isSessionDescription(item.description));
			const things = await root.get(Things, {});
			const workspace = await things.pi({}, root);
			const by = { kind: "plugin" as const, plugin: warpgatePlugin.name };

			const pendingKeys = new Set(mirrored.map(warpgateKey));
			for (const [base, entry] of [...tracked]) {
				const outcome = (await root.get(RequestOutcomeOf, { request: entry.request })).outcome.value;
				if (outcome.kind === "open") continue;
				if (outcome.kind === "resolved" || outcome.kind === "declined") {
					const approve = outcome.kind === "resolved";
					const delivered = await client.decide(entry.item, approve);
					tracked.delete(base);
					if (delivered) {
						applied.add(base);
						note(`${approve ? "approved" : "refused"}: ${itemWords(entry.item)}`);
					} else {
						applied.add(base);
						note(`already handled elsewhere: ${itemWords(entry.item)}`);
					}
					continue;
				}
				// Expired without an answer (or gone): nothing to apply; still pending in Warpgate it is raised again.
				tracked.delete(base);
				if (pendingKeys.has(base)) note(`unanswered, raised again: ${itemWords(entry.item)}`);
			}

			for (const item of mirrored) {
				const base = warpgateKey(item);
				if (tracked.has(base) || applied.has(base)) continue;
				let attempt = attempts.get(base) ?? 0;
				for (let tries = 0; tries < RAISE_TRIES; tries += 1) {
					const receipt = await raiseAsServer(
						things,
						WarpgateApproval,
						{
							workspace,
							by,
							key: `${base}:${attempt}`,
							input: approvalInput(item),
							why: approvalWhy(item),
							lasts: APPROVAL_LIFETIME_MS,
						},
						root,
					);
					if (receipt.status === "open") {
						tracked.set(base, { request: receipt.request, item });
						attempts.set(base, attempt);
						note(`waiting for your answer: ${itemWords(item)}`);
						break;
					}
					// An earlier attempt's request was answered or lapsed while this process did not watch it.
					const outcome = (await root.get(RequestOutcomeOf, { request: receipt.request })).outcome.value;
					if (outcome.kind === "resolved" || outcome.kind === "declined") {
						const approve = outcome.kind === "resolved";
						const delivered = await client.decide(item, approve);
						applied.add(base);
						note(
							delivered
								? `${approve ? "approved" : "refused"}: ${itemWords(item)}`
								: `already handled elsewhere: ${itemWords(item)}`,
						);
						break;
					}
					attempt += 1;
					attempts.set(base, attempt);
				}
			}

			// Forget what Warpgate no longer lists (an answer from the phone or the web UI, or an expiry).
			for (const base of [...applied]) if (!pendingKeys.has(base)) applied.delete(base);
			for (const base of [...attempts.keys()]) {
				if (!pendingKeys.has(base) && !tracked.has(base)) attempts.delete(base);
			}
		};

		let lastConfig = "";
		let failures = 0;
		self.open(
			async (ctx) => {
				while (ctx.abortSignal?.aborted !== true) {
					const account = readAccount();
					const config = `${account.url}\n${account.username}\n${account.token}`;
					if (config !== lastConfig) {
						lastConfig = config;
						failures = 0;
						passwordCache = undefined;
						clientCache = undefined;
					}
					let wait = POLL_MS;
					if (account.url !== "" && account.username !== "" && account.token !== "") {
						try {
							await runtime.value.host.root(sync, ctx);
							if (failures > 0) note("synced");
							failures = 0;
						} catch (error) {
							failures += 1;
							wait = Math.min(RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1), RETRY_LAST_MS);
							note(
								`error: ${error instanceof WarpgateError ? error.message : error instanceof Error ? error.name : "unknown"}`,
							);
						}
					}
					await sleep(wait, ctx.abortSignal);
				}
			},
			() => {},
		);
	});
});

/** Resolves after `ms`, or at once when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", wake);
			resolve();
		}, ms);
		const wake = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener("abort", wake, { once: true });
	});
}
