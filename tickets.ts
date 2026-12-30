// Warpgate's tickets from the requester's side: the requests, activation and the ssh config of a ticket. The
// requester's API token makes a request and activates it; the admin API (server.ts's WarpgateClient) approves it when
// the person approved the ask in Pi. Nothing here logs or answers the ticket secret: it goes straight into the 0600
// ssh config and is never returned.

import { join } from "node:path";

/** The longest a ticket may be asked for (2 h: the plugin's cap; Warpgate's maximum may be lower). */
export const MAX_DURATION_SECONDS = 7200;

/** The shortest a ticket may be asked for (Warpgate's minimum). */
export const MIN_DURATION_SECONDS = 60;

/** The reason Warpgate records when a ticket request is refused from Pi. */
export const REFUSED_REASON = "Refused from Pi";

/** How long one HTTP call may take. */
const CALL_TIMEOUT_MS = 15_000;

/** A failure of Warpgate's ticket API, with a message safe to show a person or an agent. */
export class TicketError extends Error {
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.status = status;
	}
}

/** The crew user's side of Warpgate's ticket API. */
export type TicketApi = {
	/** Warpgate's base URL, no trailing slash. */
	readonly base: string;
	/** The crew user's API token, sent as `X-Warpgate-Token`. */
	readonly token: string;
	readonly fetch: typeof fetch;
};

/** A JSON object as Warpgate answers one. */
function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

type Answer = {
	readonly status: number;
	readonly data: Record<string, unknown> | undefined;
	/** The answer's JSON when it is a list. */
	readonly list: readonly unknown[] | undefined;
	/** The status in words, with the reason Warpgate gave: "HTTP 400: Target not found". */
	readonly said: string;
};

/** The status and Warpgate's reason: only a JSON string is one (never an object or a proxy's page), the token masked. */
function saidOf(status: number, body: unknown, token: string): string {
	const reason = text(body)?.replaceAll(token, "[hidden]").replace(/\s+/g, " ").trim().slice(0, 200) ?? "";
	return `HTTP ${status}${reason === "" ? "" : `: ${reason}`}`;
}

async function call(api: TicketApi, method: string, path: string, body?: object): Promise<Answer> {
	let response: Response;
	try {
		response = await api.fetch(`${api.base}${path}`, {
			method,
			headers: {
				"X-Warpgate-Token": api.token,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: "manual",
			signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
		});
	} catch (error) {
		const why = error instanceof Error ? error.name : "failed";
		throw new TicketError(`Warpgate unreachable (${method} ${path.split("?")[0]}): ${why}`);
	}
	const raw = await response.text().catch(() => "");
	let parsed: unknown;
	try {
		parsed = raw === "" ? undefined : JSON.parse(raw);
	} catch {
		parsed = undefined;
	}
	return {
		status: response.status,
		data: record(parsed),
		list: Array.isArray(parsed) ? parsed : undefined,
		said: saidOf(response.status, parsed, api.token),
	};
}

/** Parses a duration: seconds, or a number with `s`, `m` or `h` (`90m`, `2h`); undefined for bad text. */
export function parseDuration(duration: string): number | undefined {
	const match = /^(\d+)\s*([smh]?)$/i.exec(duration.trim());
	if (match === null) return undefined;
	const count = Number(match[1]);
	const unit = (match[2] ?? "").toLowerCase();
	const seconds = unit === "h" ? count * 3600 : unit === "m" ? count * 60 : count;
	return Number.isSafeInteger(seconds) ? seconds : undefined;
}

/** A duration in words: "2 h", "1 h 30 min", "45 s". */
export function durationWords(seconds: number): string {
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const rest = seconds % 60;
	const parts: string[] = [];
	if (hours > 0) parts.push(`${hours} h`);
	if (minutes > 0) parts.push(`${minutes} min`);
	if (rest > 0 && hours === 0) parts.push(`${rest} s`);
	return parts.join(" ") === "" ? "0 s" : parts.join(" ");
}

/** What separates a Pi session's ticket requests from the other tasks' in Warpgate's lists. */
const SESSION_KEY_PREFIX = "pi:";

/** The key of one Pi session's ticket requests: `pi:` and the first 8 letters and digits of the session id. */
export function sessionKey(session: string): string {
	const compact = session.replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
	return `${SESSION_KEY_PREFIX}${compact}`;
}

/** Whether a Warpgate ticket request's description says a Pi session asked for it (its harness tool, not the sync loop). */
export function isSessionDescription(description: string): boolean {
	return description.startsWith("[pi:");
}

/** The description of a ticket request: `[key] reason`, the key in brackets letting a notifier group one task's requests. */
export function ticketDescription(key: string, reason: string): string {
	return `[${key}] ${reason}`;
}

/** The ssh settings a ticket's config names (the plugin's settings, with their defaults). */
export type SshSettings = {
	readonly host: string;
	readonly port: string;
	readonly hostKeyAlias: string;
	readonly knownHosts: string;
	readonly identity: string;
};

/** The ssh config of the active ticket for `target` (`ticket-<secret>` as the user). */
export function sshConfigText(ssh: SshSettings, target: string, secret: string): string {
	return `${[
		`Host warpgate-ticket-${target}`,
		`  HostName ${ssh.host}`,
		`  Port ${ssh.port}`,
		`  User ticket-${secret}`,
		`  HostKeyAlias ${ssh.hostKeyAlias}`,
		`  UserKnownHostsFile ${ssh.knownHosts}`,
		"  StrictHostKeyChecking yes",
		`  IdentityFile ${ssh.identity}`,
		"  IdentitiesOnly yes",
		"  IdentityAgent none",
		"  ForwardAgent no",
		"",
	].join("\n")}`;
}

/** One ticket handed to a session: what it opens, where its ssh config was written, and the ssh command prefix. */
export type TakenTicket = {
	readonly target: string;
	readonly config: string;
	readonly command: string;
};

/** What went wrong for one target. */
export type TicketProblem = { readonly target: string; readonly why: string };

/** What issuing tickets answers: the ones ready to use, and per target what failed. */
export type TicketsIssued = {
	readonly tickets: readonly TakenTicket[];
	readonly problems: readonly TicketProblem[];
};

/** What releasing tickets answers. */
export type TicketsReleased = {
	readonly released: readonly string[];
	readonly problems: readonly TicketProblem[];
};

/** A target the requester may ask a ticket for: its name and Warpgate's kind ("Ssh", "Http", "Postgres", ...). */
export type RequestableTarget = { readonly target: string; readonly kind: string };

/**
 * The targets Warpgate lets the requester ask a ticket for. Not `/targets`: that one lists only the targets a role
 * grants, which the requester should not have.
 */
export async function listTargets(api: TicketApi): Promise<RequestableTarget[]> {
	const { status, list, said } = await call(api, "GET", "/@warpgate/api/ticket-request-targets");
	if (status !== 200) throw new TicketError(`target list refused (${said})`, status);
	if (list === undefined) throw new TicketError("Warpgate answered an unreadable target list");
	return list.flatMap((entry) => {
		const target = text(record(entry)?.name);
		return target === undefined ? [] : [{ target, kind: text(record(entry)?.kind) ?? "" }];
	});
}

type Created = { readonly id: string; readonly autoApproved: boolean; readonly ticketId: string | undefined };

async function createTicketRequest(
	api: TicketApi,
	asked: { readonly target: string; readonly durationSeconds: number; readonly description: string },
): Promise<Created> {
	const { status, data, said } = await call(api, "POST", "/@warpgate/api/ticket-requests", {
		target_name: asked.target,
		duration_seconds: asked.durationSeconds,
		description: asked.description,
	});
	if (status !== 201) throw new TicketError(`ticket request refused (${said})`, status);
	const request = record(data?.request);
	const id = text(request?.id);
	if (id === undefined) throw new TicketError("Warpgate answered an unreadable ticket request");
	return {
		id,
		autoApproved: typeof data?.auto_approved_ticket_secret === "string",
		ticketId: text(request?.ticket_id),
	};
}

async function activateTicketRequest(
	api: TicketApi,
	requestId: string,
): Promise<{ readonly secret: string; readonly ticketId: string }> {
	const { status, data, said } = await call(
		api,
		"POST",
		`/@warpgate/api/ticket-requests/${encodeURIComponent(requestId)}/activate`,
	);
	if (status !== 200) throw new TicketError(`ticket activation refused (${said})`, status);
	const secret = text(data?.secret);
	const ticketId = text(record(data?.request)?.ticket_id);
	if (secret === undefined || ticketId === undefined) {
		throw new TicketError("Warpgate answered an unreadable ticket activation");
	}
	return { secret, ticketId };
}

/** Deletes one of the crew user's tickets; true when it is gone (deleted now or before). */
async function deleteTicket(api: TicketApi, ticketId: string): Promise<boolean> {
	const { status } = await call(api, "DELETE", `/@warpgate/api/my-tickets/${encodeURIComponent(ticketId)}`);
	return status === 200 || status === 204 || status === 404;
}

type RequestState = { readonly status: string; readonly denyReason: string | undefined };

async function ticketRequestState(api: TicketApi, requestId: string): Promise<RequestState> {
	const { status, data } = await call(api, "GET", `/@warpgate/api/ticket-requests/${encodeURIComponent(requestId)}`);
	if (status !== 200) throw new TicketError(`ticket request unreadable (HTTP ${status})`, status);
	const request = record(data?.request);
	const state = text(request?.status);
	if (state === undefined) throw new TicketError("Warpgate answered an unreadable ticket request");
	return { status: state, denyReason: text(request?.deny_reason) };
}

/** What issuing tickets needs: the crew user's API, the admin approve and deny, the ticket folder and ssh settings. */
export type IssueDeps = {
	readonly api: TicketApi;
	/** Approves the pending request in Warpgate as the approval user; "gone": no longer pending there. */
	readonly approve: (requestId: string) => Promise<"applied" | "gone">;
	/** Refuses the pending request in Warpgate (cleanup of a request that failed here); "gone": no longer pending. */
	readonly deny: (requestId: string, reason: string) => Promise<"applied" | "gone">;
	/** The session's ticket folder: its ssh configs and ticket ids go here (0700, files 0600). */
	readonly folder: string;
	/** Writes a file with mode 0600, making its folder 0700 when needed. */
	readonly writeFile: (path: string, text: string) => void;
	readonly ssh: SshSettings;
};

/** The reason a request that failed here is refused with in Warpgate. */
const CLEANUP_REASON = "Failed after the approval from Pi";

/** What Warpgate's auto-approval means: never use that ticket. */
const AUTO_APPROVED =
	"Warpgate auto-approved the request (the user has role access to the target, auto-approve of existing access is on " +
	"and the target does not require ticket approval); its ticket was deleted. Fix those three Warpgate settings: " +
	"remove the role grant on the target, turn auto-approve of existing access off, and require ticket approval on " +
	"the target.";

/**
 * Issues one ticket per target: asks Warpgate for the ticket request (requester user), approves it as the approval user,
 * activates it and writes its ssh config. A target that fails is reported in `problems` and the others go on.
 */
export async function issueTickets(
	deps: IssueDeps,
	asked: { readonly targets: readonly string[]; readonly durationSeconds: number; readonly description: string },
): Promise<TicketsIssued> {
	const tickets: TakenTicket[] = [];
	const problems: TicketProblem[] = [];
	for (const target of asked.targets) {
		try {
			const outcome = await issueOne(deps, target, asked);
			if (typeof outcome === "string") problems.push({ target, why: outcome });
			else tickets.push(outcome);
		} catch (error) {
			problems.push({ target, why: error instanceof Error ? error.message : "unexpected failure" });
		}
	}
	return { tickets, problems };
}

async function issueOne(
	deps: IssueDeps,
	target: string,
	asked: { readonly durationSeconds: number; readonly description: string },
): Promise<TakenTicket | string> {
	const created = await createTicketRequest(deps.api, {
		target,
		durationSeconds: asked.durationSeconds,
		description: asked.description,
	});
	if (created.autoApproved) {
		// The user still has role access and auto-approve is on: close that ticket rather than use it.
		if (created.ticketId !== undefined) await deleteTicket(deps.api, created.ticketId).catch(() => false);
		return AUTO_APPROVED;
	}
	const decision = await deps.approve(created.id);
	if (decision === "gone") {
		// Answered elsewhere (Warpgate's pages, the phone) or expired: only an approved request can be activated.
		const state = await ticketRequestState(deps.api, created.id);
		if (state.status !== "Approved") {
			if (state.status === "Denied") {
				return `refused in Warpgate${state.denyReason === undefined ? "" : ` (${state.denyReason})`}`;
			}
			return `closed in Warpgate (${state.status})`;
		}
	}
	let activated: { readonly secret: string; readonly ticketId: string };
	try {
		activated = await activateTicketRequest(deps.api, created.id);
	} catch (error) {
		// An approved request stays redeemable in Warpgate until it is activated or deleted there.
		if (error instanceof TicketError) return `approved but not activated: ${error.message}`;
		throw error;
	}
	const config = join(deps.folder, `${target}.ssh_config`);
	try {
		deps.writeFile(config, sshConfigText(deps.ssh, target, activated.secret));
		deps.writeFile(join(deps.folder, `${target}.ticket_id`), activated.ticketId);
	} catch {
		await deleteTicket(deps.api, activated.ticketId).catch(() => false);
		await deps.deny(created.id, CLEANUP_REASON).catch(() => "gone" as const);
		return "ticket activated but its ssh config could not be written; the ticket was deleted";
	}
	return {
		target,
		config,
		command: `ssh -F ${config} warpgate-ticket-${target}`,
	};
}

/** What releasing tickets needs: the crew user's API and the session's ticket files. */
export type ReleaseDeps = {
	readonly api: TicketApi;
	readonly folder: string;
	/** The text of a file, or undefined when it is missing. */
	readonly readFile: (path: string) => string | undefined;
	/** Removes a file; a missing one is fine. */
	readonly removeFile: (path: string) => void;
};

/** Deletes the session's tickets for `targets` in Warpgate and removes their ssh configs (a missing one is skipped). */
export async function releaseTickets(deps: ReleaseDeps, targets: readonly string[]): Promise<TicketsReleased> {
	const released: string[] = [];
	const problems: TicketProblem[] = [];
	for (const target of targets) {
		const idFile = join(deps.folder, `${target}.ticket_id`);
		const config = join(deps.folder, `${target}.ssh_config`);
		const ticketId = deps.readFile(idFile)?.trim();
		if (ticketId === undefined || ticketId === "") {
			deps.removeFile(config);
			continue;
		}
		try {
			if (!(await deleteTicket(deps.api, ticketId))) {
				problems.push({ target, why: "Warpgate refused to delete the ticket" });
				continue;
			}
			deps.removeFile(idFile);
			deps.removeFile(config);
			released.push(target);
		} catch (error) {
			problems.push({ target, why: error instanceof TicketError ? error.message : "unexpected failure" });
		}
	}
	return { released, problems };
}
