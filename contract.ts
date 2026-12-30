// The Warpgate account kind (`patout.warpgate.account`: one thing in Pi, seeded: the Warpgate address and saved
// sign-in the approval sync uses, and the tickets agents request with its Use), the approval request type
// (`patout.warpgate.approval`: Warpgate's pending session approvals and ticket requests, raised in Pi's Inbox for you
// to answer) and the ticket request type (`patout.warpgate.ticket`: an agent's ask for a ticket, raised from its
// tool call; answering it approves the ticket in Warpgate). The password lives in Pi's vault (Secrets), never in the
// thing's state nor a file.

import {
	admin,
	arr,
	bool,
	editor,
	type IdOf,
	int,
	lit,
	method,
	obj,
	opt,
	type Static,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { warpgatePlugin } from "./plugin.ts";

/** A Warpgate user name, as typed: `pi-approvals`. */
export const Username = str({ min: 1, max: 100 });

/** The password as typed; it goes straight to the vault. */
export const Password = str({ min: 1, max: 500 });

/** The Warpgate base address, as typed: `https://warpgate.example.com`; "" when none is set yet. */
export const Address = str({ max: 300, pattern: "^(https?://\\S+)?$" });

/** The SSH host the ticket's ssh config names; "" follows the Warpgate address's host. */
export const SshHost = str({ max: 200, pattern: "^\\S*$" });

/** The SSH port the ticket's ssh config names; "" uses Warpgate's default, 2222. */
export const SshPort = str({ max: 5, pattern: "^([0-9]{1,5})?$" });

/** A file path as typed (`~` is the home folder, no whitespace); "" uses the plugin's default. */
export const FilePath = str({ max: 400, pattern: "^\\S*$" });

/** How long the person has to answer a raised approval before it lapses (and is raised again while Warpgate still
 * asks). A request's `lasts` at raise may not exceed it. */
export const APPROVAL_LIFETIME_MS = 30 * 60_000;

/** How long an agent's ticket ask stays open: the hour a Warpgate ticket request is commonly given before an
 * unanswered one is cleaned up; Warpgate itself never expires a ticket request. */
export const TICKET_LIFETIME_MS = 60 * 60_000;

/** The two things Warpgate asks a person about: opening a session, or giving a ticket for a target. */
export const ApprovalKind = union([lit("session"), lit("ticket")]);

/** What an approval request tells the person: everything the card and the Inbox show. */
export const ApprovalInput = obj({
	kind: ApprovalKind,
	/** Who asks Warpgate (a Warpgate user name). */
	username: str({ max: 200 }),
	/** The target they ask to open. */
	target: str({ max: 300 }),
	/** A session's protocol (ssh, http, ...); "" for a ticket. */
	protocol: str({ max: 40 }),
	/** The address a session comes from; "" when Warpgate gives none. */
	address: str({ max: 100 }),
	/** A ticket's duration in words ("1 h 30 min", "unlimited"); "" for a session or one of no stated duration. */
	duration: str({ max: 60 }),
	/** A ticket request's free text, written by the requester (shown as plain text); "" when none. */
	description: str({ max: 400 }),
});

// Two shapes of both requests' inputs ran as version 1 (the limits of `target`, the pattern of `targets`), and Pi refuses
// a request type whose shape changed at the same version: version 2 is accepted after either.

/** The approval input, as a value. */
export type ApprovalInputData = Static<typeof ApprovalInput>;

/** One approval as its line in the Inbox row and elsewhere. */
export function describeApproval(input: ApprovalInputData): string {
	if (input.kind === "ticket") {
		const duration = input.duration === "" ? "" : ` · ${input.duration}`;
		return `Ticket · ${input.username} → ${input.target}${duration}`;
	}
	const protocol = input.protocol === "" ? "" : ` · ${input.protocol}`;
	const address = input.address === "" ? "" : ` · from ${input.address}`;
	return `Session · ${input.username} → ${input.target}${protocol}${address}`;
}

/** An approval Warpgate asks a person about: raised by this plugin's server code; a person at Admin (the owner)
 * answers: an answer approves once, a decline refuses. `notice: false`: no status entry and no card anywhere — the
 * Inbox is where it shows. */
export const WarpgateApproval = warpgatePlugin.request("approval", {
	version: 2,
	input: ApprovalInput,
	answer: obj({}),
	migrate: { input: (old) => old as ApprovalInputData, answer: () => ({}) },
	answeredBy: { atLeast: admin },
	lasts: APPROVAL_LIFETIME_MS,
	describe: describeApproval,
	title: messages.message("requestTitle"),
	waiting: "Waiting for your decision in the Inbox",
});

/** A Warpgate approval's input, as the request form's props hold it. */
export type WarpgateApprovalInput = Static<typeof ApprovalInput>;

/** A Warpgate target name, as typed: `web-01` (letters, digits, `.`, `_` and `-`; no path separators). */
export const TargetName = str({ min: 1, max: 100, pattern: "^[A-Za-z0-9._-]+$" });

/** A ticket duration as typed: seconds, or a number with `s`, `m` or `h` (`30m`, `2h`). */
export const DurationArg = str({ min: 1, max: 20 });

/** Why a ticket is needed, in the asker's words (shown to the person asked and recorded in Warpgate). */
export const Reason = str({ min: 1, max: 400 });

/** What a ticket request raised by an agent tells the person: the targets, the duration in words, the reason. */
export const TicketInput = obj({
	/** The targets the agent asks to open (Warpgate target names). */
	targets: arr(TargetName, { min: 1, max: 8 }),
	/** The requested duration in words: "1 h 30 min". */
	duration: str({ max: 60 }),
	/** Why the ticket is needed (the agent's words, shown as plain text). */
	reason: str({ max: 400 }),
});

/** A ticket request's input, as a value. */
export type WarpgateTicketInput = Static<typeof TicketInput>;

/** One ticket request as its line in the Inbox row and elsewhere. */
export function describeTicket(input: WarpgateTicketInput): string {
	return `Ticket · ${input.targets.join(", ")} · ${input.duration}`;
}

/** An agent's ask for a ticket: raised from the tool call it parks (`request-ticket`), in that session's Inbox; a
 * person at Admin answers it; an answer asks and approves the ticket in Warpgate, and issues it. `notice: false`: the
 * parked call wakes on the settlement (`RequestSettled`), no status entry and no turn of its own. */
export const WarpgateTicket = warpgatePlugin.request("ticket", {
	version: 2,
	input: TicketInput,
	answer: obj({}),
	migrate: { input: (old) => old as WarpgateTicketInput, answer: () => ({}) },
	answeredBy: { atLeast: admin },
	lasts: TICKET_LIFETIME_MS,
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	describe: describeTicket,
	title: messages.message("ticketTitle"),
	waiting: "Waiting for your decision in the Inbox",
});

/** One ticket an agent can use: the target it opens, the ssh config on This device and the ssh command prefix. */
export const TakenTicket = obj({
	target: str(),
	/** The ssh config of the active ticket (0600), with the ticket's secret in it. */
	config: str(),
	/** The ssh command prefix: `ssh -F <config> warpgate-ticket-<target>` (append the remote command). */
	command: str(),
});

/** What taking tickets answers: the tickets ready to use, and per target what failed. */
export const TicketsTaken = obj({
	tickets: arr(TakenTicket),
	problems: arr(obj({ target: str(), why: str() })),
});

/** What taking tickets answers, as a value. */
export type TicketsTakenData = Static<typeof TicketsTaken>;

/** What listing targets answers: the targets a ticket can be asked for, with Warpgate's kind ("Ssh", "Http", ...). */
export const TargetsListed = obj({ targets: arr(obj({ target: str(), kind: str() })) });

/** What listing targets answers, as a value. */
export type TargetsListedData = Static<typeof TargetsListed>;

/** What releasing tickets answers. */
export const TicketsReleased = obj({
	released: arr(str()),
	problems: arr(obj({ target: str(), why: str() })),
});

/** What releasing tickets answers, as a value. */
export type TicketsReleasedData = Static<typeof TicketsReleased>;

/** The account's settings: where Warpgate is, its ssh endpoint and files, and the requester's API token file. An
 * empty field keeps its default (see the Settings hints). */
export const SettingsInput = obj({
	url: Address,
	sshHost: SshHost,
	sshPort: SshPort,
	sshIdentity: FilePath,
	knownHosts: FilePath,
	tokenFile: FilePath,
});

/** The settings, as a value. */
export type SettingsData = Static<typeof SettingsInput>;

/** The Warpgate account: the address and saved sign-in the approval sync uses, and the tickets agents request. One
 * thing in Pi, seeded. */
export const AccountKind = warpgatePlugin.thing("account", {
	version: 1,
	seed: { name: "Warpgate", input: {} },
	input: obj({}),
	state: {
		url: str(),
		username: str(),
		hasPassword: bool(),
		sshHost: str(),
		sshPort: str(),
		sshIdentity: str(),
		knownHosts: str(),
		tokenFile: str(),
		status: str(),
	},
	methods: {
		/** Saves where Warpgate is, its ssh endpoint and files, and the requester user's API token file. */
		setSettings: method(SettingsInput),
		/** Saves `username` and `password`; the password goes into Pi's vault, never the account's state. */
		setCredentials: method(obj({ username: Username, password: Password })),
		/** Forgets the saved sign-in. */
		forget: method(),
		/** Lists the targets the requester user may ask a ticket for; asks nothing of the person. */
		listTargets: method(obj({}), TargetsListed),
		/**
		 * Requests, approves and activates a Warpgate ticket per target for the calling session and writes its ssh config;
		 * answers the configs and the ssh commands, never a secret.
		 */
		takeTickets: method(
			obj({
				targets: arr(TargetName, { min: 1, max: 8 }),
				durationSeconds: int({ min: 60, max: 7200 }),
				reason: Reason,
			}),
			TicketsTaken,
		),
		/** Deletes the calling session's tickets for `targets` (all of them when omitted) and removes their ssh configs. */
		releaseTickets: method(obj({ targets: opt(arr(TargetName, { min: 1, max: 8 })) }), TicketsReleased),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: [
				"url",
				"username",
				"hasPassword",
				"sshHost",
				"sshPort",
				"sshIdentity",
				"knownHosts",
				"tokenFile",
				"status",
			],
			atLeast: viewer,
		},
		edit: {
			label: messages.message("tickEdit"),
			for: "people",
			gives: ["read", "setSettings", "setCredentials", "forget"],
			atLeast: editor,
		},
		use: {
			label: messages.message("tickUse"),
			for: "agents",
			gives: ["read", "listTargets", "takeTickets", "releaseTickets"],
			atLeast: viewer,
		},
	},
});

/** An account's id. */
export type AccountId = IdOf<typeof AccountKind>;

/** An account's id as a schema. */
export const AccountId = str<AccountId>();
