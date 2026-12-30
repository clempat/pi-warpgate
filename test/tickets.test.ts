// The ticket flow without Warpgate: durations, ssh configs, and issueTickets/releaseTickets against a Wargate stand-in
// (a fake fetch): the user token's requests, the admin approve, activation, the 0600 configs and the failures.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	durationWords,
	type IssueDeps,
	isSessionDescription,
	issueTickets,
	listTargets,
	parseDuration,
	type ReleaseDeps,
	releaseTickets,
	type SshSettings,
	sessionKey,
	sshConfigText,
	type TicketApi,
	ticketDescription,
} from "../tickets.ts";

const SSH: SshSettings = {
	host: "warpgate.example.com",
	port: "2222",
	hostKeyAlias: "warpgate.example.com",
	knownHosts: "/home/test/.ssh/known_hosts",
	identity: "/home/test/.ssh/id_ed25519",
};

const FOLDER = "/home/test/.local/share/pi-warpgate/tickets/session";

type Call = {
	readonly method: string;
	readonly path: string;
	readonly token: string | undefined;
	readonly body: unknown;
};

/** A Warpgate stand-in: `route` answers one call with a status and JSON body. */
function warpgate(route: (call: Call) => { readonly status: number; readonly body?: unknown } | undefined) {
	const calls: Call[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			token: headers.get("x-warpgate-token") ?? undefined,
			body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
		};
		calls.push(call);
		const answer = route(call);
		if (answer === undefined) throw new Error(`unexpected call: ${call.method} ${call.path}`);
		return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
			status: answer.status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
	return { calls, fetch: fetchImpl };
}

/** The deps of `issueTickets` with a Warpgate stand-in, recording what the approval and the files were given. */
function deps(
	api: TicketApi,
	answer: {
		readonly approve?: "applied" | "gone";
		readonly deny?: (id: string, reason: string) => "applied" | "gone";
	},
	written: Map<string, string>,
) {
	const approved: string[] = [];
	const denied: { id: string; reason: string }[] = [];
	const value: IssueDeps = {
		api,
		approve: async (id) => {
			approved.push(id);
			return answer.approve ?? "applied";
		},
		deny: async (id, reason) => {
			denied.push({ id, reason });
			return (answer.deny ?? (() => "applied"))(id, reason);
		},
		folder: FOLDER,
		writeFile: (path, text) => {
			written.set(path, text);
		},
		ssh: SSH,
	};
	return { value, approved, denied };
}

function ticketApi(fetchImpl: typeof fetch): TicketApi {
	return { base: "https://warpgate.example.com", token: "user-token", fetch: fetchImpl };
}

it("parses the durations the tool accepts and words them", () => {
	assert.equal(parseDuration("90"), 90);
	assert.equal(parseDuration("45s"), 45);
	assert.equal(parseDuration("30m"), 1800);
	assert.equal(parseDuration("2h"), 7200);
	assert.equal(parseDuration("1h30"), undefined);
	assert.equal(parseDuration("soon"), undefined);
	assert.equal(durationWords(5400), "1 h 30 min");
	assert.equal(durationWords(45), "45 s");
	assert.equal(durationWords(7200), "2 h");
});

it("keys a session's ticket requests and names the pi ones", () => {
	const key = sessionKey("0198c0de-1111-7000-8000-000000000000");
	assert.equal(key, "pi:0198c0de");
	assert.equal(ticketDescription(key, "reach web-01"), "[pi:0198c0de] reach web-01");
	assert.equal(isSessionDescription("[pi:0198c0de] reach web-01"), true);
	assert.equal(isSessionDescription("[crew-7] reach web-01"), false);
});

it("writes the ssh config, the secret only in the User line", () => {
	const text = sshConfigText(SSH, "web-01", "s3cret");
	assert.match(text, /^Host warpgate-ticket-web-01\n/);
	assert.match(text, /\n {2}HostName warpgate\.example\.com\n/);
	assert.match(text, /\n {2}Port 2222\n/);
	assert.match(text, /\n {2}User ticket-s3cret\n/);
	assert.match(text, /\n {2}IdentityFile \/home\/test\/\.ssh\/id_ed25519\n/);
	assert.match(text, /\n {2}StrictHostKeyChecking yes\n/);
});

it("asks Warpgate, approves, activates and writes the config; the answer never holds the secret", async () => {
	const seen = warpgate((call) => {
		if (call.method === "POST" && call.path === "/@warpgate/api/ticket-requests") {
			return { status: 201, body: { request: { id: "r1", status: "Pending" } } };
		}
		if (call.method === "POST" && call.path === "/@warpgate/api/ticket-requests/r1/activate") {
			return { status: 200, body: { request: { ticket_id: "t1" }, secret: "s3cret" } };
		}
		return undefined;
	});
	const written = new Map<string, string>();
	const { value, approved } = deps(ticketApi(seen.fetch), {}, written);
	const result = await issueTickets(value, {
		targets: ["web-01"],
		durationSeconds: 3600,
		description: "[pi:0198c0de] read the logs",
	});
	assert.deepEqual(approved, ["r1"]);
	assert.equal(seen.calls[0]?.token, "user-token");
	assert.deepEqual(seen.calls[0]?.body, {
		target_name: "web-01",
		duration_seconds: 3600,
		description: "[pi:0198c0de] read the logs",
	});
	assert.deepEqual(result.problems, []);
	assert.deepEqual(
		result.tickets.map((ticket) => ticket.target),
		["web-01"],
	);
	const ticket = result.tickets[0];
	assert.equal(ticket?.config, `${FOLDER}/web-01.ssh_config`);
	assert.match(ticket?.command ?? "", /^ssh -F .*\/web-01\.ssh_config warpgate-ticket-web-01$/);
	assert.match(written.get(`${FOLDER}/web-01.ssh_config`) ?? "", /User ticket-s3cret/);
	assert.equal(written.get(`${FOLDER}/web-01.ticket_id`), "t1");
	assert.ok(!JSON.stringify(result).includes("s3cret"), "the secret is not in the answer");
});

it("lists the targets a ticket can be asked for, by name and kind only", async () => {
	const seen = warpgate((call) =>
		call.method === "GET" && call.path === "/@warpgate/api/ticket-request-targets"
			? {
					status: 200,
					body: [
						{ id: "1", name: "web-01", kind: "Ssh", ticket_max_duration_seconds: 3600 },
						{ id: "2", name: "db", kind: "Postgres" },
						{ id: "3" },
					],
				}
			: undefined,
	);
	assert.deepEqual(await listTargets(ticketApi(seen.fetch)), [
		{ target: "web-01", kind: "Ssh" },
		{ target: "db", kind: "Postgres" },
	]);
	assert.deepEqual(
		seen.calls.map((call) => [call.method, call.token]),
		[["GET", "user-token"]],
	);
	const refused = warpgate(() => ({ status: 403, body: "Self-service tickets are not enabled" }));
	await assert.rejects(listTargets(ticketApi(refused.fetch)), {
		message: "target list refused (HTTP 403: Self-service tickets are not enabled)",
	});
	const garbled = warpgate(() => ({ status: 200, body: { targets: [] } }));
	await assert.rejects(listTargets(ticketApi(garbled.fetch)), /unreadable target list/);
});

it("says why Warpgate refused a target, never the token nor a body that is not a reason", async () => {
	const bodies: Record<string, unknown> = {
		typo: "Target not found",
		echo: "bad token user-token\n  sent",
		object: { secret: "s3cret" },
		long: "x".repeat(5000),
	};
	const seen = warpgate((call) => ({
		status: 400,
		body: bodies[(call.body as { target_name: string }).target_name],
	}));
	const { value } = deps(ticketApi(seen.fetch), {}, new Map());
	const { problems } = await issueTickets(value, {
		targets: Object.keys(bodies),
		durationSeconds: 60,
		description: "[pi:x] y",
	});
	assert.deepEqual(
		problems.map((problem) => problem.why),
		[
			"ticket request refused (HTTP 400: Target not found)",
			"ticket request refused (HTTP 400: bad token [hidden] sent)",
			"ticket request refused (HTTP 400)",
			`ticket request refused (HTTP 400: ${"x".repeat(200)})`,
		],
	);
});

it("closes an auto-approved ticket and says why a target failed", async () => {
	const seen = warpgate((call) => {
		if (call.method === "POST" && call.path === "/@warpgate/api/ticket-requests") {
			return {
				status: 201,
				body: { request: { id: "r1", ticket_id: "t1" }, auto_approved_ticket_secret: "never" },
			};
		}
		if (call.method === "DELETE" && call.path === "/@warpgate/api/my-tickets/t1") return { status: 204 };
		return undefined;
	});
	const { value, approved } = deps(ticketApi(seen.fetch), {}, new Map());
	const result = await issueTickets(value, { targets: ["web-01"], durationSeconds: 60, description: "[pi:x] y" });
	assert.deepEqual(approved, [], "an auto-approved request is never approved by the plugin");
	assert.deepEqual(result.tickets, []);
	assert.match(result.problems[0]?.why ?? "", /auto-approved/);
	assert.ok(seen.calls.some((call) => call.method === "DELETE" && call.path === "/@warpgate/api/my-tickets/t1"));
});

it("activates a request approved elsewhere, and reports one refused elsewhere", async () => {
	const seen = warpgate((call) => {
		if (call.method === "POST" && call.path === "/@warpgate/api/ticket-requests") {
			const target = (call.body as { target_name: string }).target_name;
			return { status: 201, body: { request: { id: target === "a" ? "ra" : "rb" } } };
		}
		if (call.method === "GET" && call.path === "/@warpgate/api/ticket-requests/ra") {
			return { status: 200, body: { request: { status: "Approved" } } };
		}
		if (call.method === "GET" && call.path === "/@warpgate/api/ticket-requests/rb") {
			return { status: 200, body: { request: { status: "Denied", deny_reason: "pas maintenant" } } };
		}
		if (call.method === "POST" && call.path === "/@warpgate/api/ticket-requests/ra/activate") {
			return { status: 200, body: { request: { ticket_id: "ta" }, secret: "sa" } };
		}
		return undefined;
	});
	const written = new Map<string, string>();
	const { value } = deps(ticketApi(seen.fetch), { approve: "gone" }, written);
	const result = await issueTickets(value, { targets: ["a", "b"], durationSeconds: 60, description: "[pi:x] y" });
	assert.deepEqual(
		result.tickets.map((ticket) => ticket.target),
		["a"],
	);
	assert.equal(written.get(`${FOLDER}/a.ticket_id`), "ta");
	assert.match(result.problems[0]?.why ?? "", /refused in Warpgate \(pas maintenant\)/);
	assert.equal(result.problems[0]?.target, "b");
});

it("reports an approved request that could not be activated, and deletes a ticket whose config failed", async () => {
	const seen = warpgate((call) => {
		if (call.method === "POST" && call.path === "/@warpgate/api/ticket-requests") {
			return { status: 201, body: { request: { id: "r1" } } };
		}
		if (
			call.method === "POST" &&
			call.path === "/@warpgate/api/ticket-requests/r1/activate" &&
			seen.calls.filter((c) => c.path.endsWith("/activate")).length === 1
		) {
			return { status: 500, body: "boom" };
		}
		if (call.method === "POST" && call.path === "/@warpgate/api/ticket-requests/r1/activate") {
			return { status: 200, body: { request: { ticket_id: "t1" }, secret: "s1" } };
		}
		if (call.method === "DELETE" && call.path === "/@warpgate/api/my-tickets/t1") return { status: 204 };
		return undefined;
	});
	const failedActivation = deps(ticketApi(seen.fetch), {}, new Map());
	const first = await issueTickets(failedActivation.value, {
		targets: ["a"],
		durationSeconds: 60,
		description: "[pi:x] y",
	});
	assert.match(first.problems[0]?.why ?? "", /approved but not activated/);

	const failingWrite: IssueDeps = {
		...deps(ticketApi(seen.fetch), {}, new Map()).value,
		writeFile: () => {
			throw new Error("disk full");
		},
	};
	const second = await issueTickets(failingWrite, { targets: ["a"], durationSeconds: 60, description: "[pi:x] y" });
	assert.match(second.problems[0]?.why ?? "", /ssh config could not be written/);
	assert.ok(seen.calls.some((call) => call.method === "DELETE" && call.path === "/@warpgate/api/my-tickets/t1"));
});

it("releases the session's tickets and removes their files", async () => {
	const seen = warpgate((call) => {
		if (
			call.method === "DELETE" &&
			(call.path === "/@warpgate/api/my-tickets/t1" || call.path === "/@warpgate/api/my-tickets/t2")
		) {
			return { status: 204 };
		}
		return undefined;
	});
	const files = new Map<string, string>([
		[`${FOLDER}/a.ticket_id`, "t1\n"],
		[`${FOLDER}/a.ssh_config`, "Host warpgate-ticket-a\n"],
		[`${FOLDER}/b.ticket_id`, "t2"],
		[`${FOLDER}/c.ssh_config`, "Host warpgate-ticket-c\n"],
	]);
	const value: ReleaseDeps = {
		api: ticketApi(seen.fetch),
		folder: FOLDER,
		readFile: (path) => files.get(path),
		removeFile: (path) => {
			files.delete(path);
		},
	};
	const result = await releaseTickets(value, ["a", "b", "c"]);
	assert.deepEqual([...result.released], ["a", "b"]);
	assert.deepEqual(result.problems, []);
	assert.equal(files.has(`${FOLDER}/a.ticket_id`), false);
	assert.equal(files.has(`${FOLDER}/a.ssh_config`), false);
	assert.equal(files.has(`${FOLDER}/b.ticket_id`), false);
	assert.equal(files.has(`${FOLDER}/c.ssh_config`), false, "a config without a ticket id is removed too");
});
