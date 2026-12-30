// The agents' tools for the Warpgate account (target §6): `request-ticket` asks the person, in this session's Inbox,
// for a Warpgate ticket to the targets named and waits for their answer (the call parks on the request's settlement);
// approved, the plugin asks Warpgate and approves it there, activates the ticket and writes its private ssh config.
// `list-targets` lists the targets a ticket can be asked for; `release-ticket` deletes the session's tickets and their
// configs. Nothing is held: each call opens the account with Use. The Warpgate tokens never reach the agent: the server's methods read them.

import {
	agentTool,
	arr,
	type Context,
	defineFacet,
	obj,
	opt,
	type RequestId,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { chord, RequestSettled, raiseAsAgents } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, getThingWith, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	AccountId,
	AccountKind,
	DurationArg,
	Reason,
	TargetName,
	TargetsListed,
	TicketsReleased,
	TicketsTaken,
	type TicketsTakenData,
	WarpgateTicket,
	type WarpgateTicketInput,
} from "./contract.ts";
import { durationWords, MAX_DURATION_SECONDS, MIN_DURATION_SECONDS, parseDuration } from "./tickets.ts";

export default defineFacet((_host, self) => {
	thingTools(self, AccountKind, {
		description:
			"Warpgate access: list the targets, ask the person for a ticket to one (it is approved in Warpgate on their " +
			"answer) and release it when done.",
		instructions:
			"A ticket reaches one Warpgate target over SSH: `ssh -F <config> warpgate-ticket-<target> <command>`, using " +
			"the config `request-ticket` answers. Take target names from `list-targets`, never guess them. You never approve a ticket: the person answers the ask in the Inbox " +
			"and the call waits for them. Release the tickets with `release-ticket` when the task no longer needs them.",
		tools: () => [listTargets(), requestTicket(), releaseTicket()],
	});
});

/** Where the account's id comes from, as the tools' descriptions say it. */
const ACCOUNT_FROM =
	`\`account\` from ${agentTool(Workspace.name, "things")}({ kind: "patout__warpgate__account" }), ` +
	"the one thing of its kind, at Pi";

/** Why the request is raised, as its card and the Inbox show it. */
const WHY = "The agent asks for a Warpgate ticket to reach the targets it named.";

/** What a parked `request-ticket` call holds between its runs: the request the person answers. */
type Parked = { readonly request: RequestId };

/** What the agent is told when the person did not approve (or did not answer). */
function refusal(status: "declined" | "expired" | "closed"): string {
	if (status === "expired") return "Nobody answered the ticket request in time (60 minutes).";
	if (status === "closed") return "The ticket request was closed.";
	return "The person refused the ticket request.";
}

/** An error result for the agent: what happened, in words. */
function failed(text: string) {
	return { isError: true as const, output: [{ type: "text" as const, text }] };
}

/** Asks Warpgate for the tickets (the person's answer given), through the account's server method. */
async function take(
	account: AccountId,
	ask: { readonly targets: readonly string[]; readonly durationSeconds: number; readonly reason: string },
	context: Context,
): Promise<TicketsTakenData> {
	return chord(async (ctx) => {
		const use = await getThingWith(AccountKind, account, "use", ctx);
		return use.takeTickets(
			{ targets: [...ask.targets], durationSeconds: ask.durationSeconds, reason: ask.reason },
			ctx,
		);
	}, context);
}

/** `list-targets`: the targets a ticket can be asked for; reads only, nobody is asked. */
function listTargets() {
	return defineTool({
		name: "list-targets",
		description:
			"Lists the Warpgate targets a ticket can be asked for, as `{ targets: [{ target, kind }] }`: `target` is the " +
			"name `request-ticket` takes and `kind` is Warpgate's (`Ssh`, `Http`, `Postgres`, ...; the ssh config of a " +
			"ticket serves `Ssh` ones). Reads only: nobody is asked and no ticket is made. A target missing here takes no " +
			`ticket requests or is hidden from the requester user. (\`account\`: ${ACCOUNT_FROM}.)`,
		parameters: obj({ account: AccountId }),
		structuredOutputSchema: TargetsListed,
		execute: async ({ account }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const use = await getThingWith(AccountKind, account, "use", ctx);
					return use.listTargets({}, ctx);
				}, context),
			),
	});
}

/** `request-ticket`: asks the person for a ticket to each target; approved, the tickets are issued and activated. */
function requestTicket() {
	return defineTool({
		name: "request-ticket",
		description:
			"Asks the person, in this session's Inbox, for a Warpgate ticket to each target in `targets`; the call waits " +
			"for their answer (it may take a while). On approval Warpgate is asked and approves the ticket, activates " +
			"it, and a private ssh config is written for each target on This device; answers " +
			"`{ tickets: [{ target, config, command }], problems: [{ target, why }] }`: `command` is the ssh prefix " +
			"`ssh -F <config> warpgate-ticket-<target>` (append the remote command) and `problems` says per target " +
			"what failed, with Warpgate's reason (nothing is asked of Warpgate when the person refuses or nobody answers in 60 minutes, which " +
			"is an error result). `duration` is seconds or a number with `s`, `m` or `h` (e.g. `30m`, `2h`), from 60 s " +
			"to 2 h; `reason` is shown to the person and recorded in Warpgate. Release the tickets with " +
			`\`release-ticket\` when the task ends. (\`account\`: ${ACCOUNT_FROM}.)`,
		parameters: obj({
			account: AccountId,
			targets: arr(TargetName, { min: 1, max: 8 }),
			duration: DurationArg,
			reason: Reason,
		}),
		structuredOutputSchema: TicketsTaken,
		execute: async ({ account, targets, duration, reason }, api, context) => {
			const seconds = parseDuration(duration);
			if (seconds === undefined) {
				return failed(`Bad duration "${duration}": give seconds or a number with s, m or h (e.g. 90m, 2h).`);
			}
			if (seconds < MIN_DURATION_SECONDS || seconds > MAX_DURATION_SECONDS) {
				return failed(
					`Duration ${duration} is ${seconds} s: ask for ${MIN_DURATION_SECONDS} s to ${MAX_DURATION_SECONDS} s (2 h) ` +
						"and ask again when it ends.",
				);
			}
			const said = reason.replace(/\s+/g, " ").trim();
			if (said === "") return failed("Say why the ticket is needed, in `reason`: it is shown to the person asked.");
			const wanted = [...new Set(targets)];
			const ask = { targets: wanted, durationSeconds: seconds, reason: said };
			const parked = api.checkpoint as Parked | undefined;
			if (parked === undefined) {
				// The tool's context carries the invocation: the request shows under this call and its settlement wakes it.
				const receipt = await raiseAsAgents(
					WarpgateTicket,
					{
						input: {
							targets: wanted,
							duration: durationWords(seconds),
							reason: said,
						} satisfies WarpgateTicketInput,
						why: WHY,
					},
					context,
				);
				if (receipt.status === "open") {
					return {
						kind: "sleep" as const,
						signals: [RequestSettled.key(receipt.request)],
						checkpoint: { request: receipt.request } satisfies Parked,
					};
				}
				// A retry of this exact call (its raise already settled): use the stored outcome.
				if (receipt.status !== "resolved") return failed(refusal(receipt.status));
				return answered(await take(account, ask, context));
			}
			const settled = await api.readSignal(RequestSettled, parked.request, context);
			if (settled?.kind !== "value") {
				// Woken for something else (a registry change): nothing was answered yet; wait on the same request.
				return {
					kind: "sleep" as const,
					signals: [RequestSettled.key(parked.request)],
					checkpoint: parked,
				};
			}
			if (settled.value.status !== "resolved") return failed(refusal(settled.value.status));
			const result = await take(account, ask, context);
			// No ticket at all: an error, so a script's call throws as it would on any other failure.
			return result.tickets.length === 0 ? { ...answered(result), isError: true as const } : answered(result);
		},
	});
}

/** `release-ticket`: deletes the session's tickets for `targets` (all of them when omitted) and their ssh configs. */
function releaseTicket() {
	return defineTool({
		name: "release-ticket",
		description:
			"Deletes this session's Warpgate tickets for `targets` (their ssh configs go too, closing any session on " +
			"them); with no `targets`, every ticket of this session. Answers `{ released, problems }`: the targets " +
			`whose ticket is gone, and per target what failed. (\`account\`: ${ACCOUNT_FROM}.)`,
		parameters: obj({
			account: AccountId,
			targets: opt(arr(TargetName, { min: 1, max: 8 })),
		}),
		structuredOutputSchema: TicketsReleased,
		execute: async ({ account, targets }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const use = await getThingWith(AccountKind, account, "use", ctx);
					return use.releaseTickets(targets === undefined ? {} : { targets }, ctx);
				}, context),
			),
	});
}
