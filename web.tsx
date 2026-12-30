// The Warpgate account on the page: its Settings part (where the person saves where Warpgate is and its sign-in) and
// the approval requests' forms (the Inbox's detail view: the details and the two actions).
// The password field never shows a saved password back (there is none to show: the value is in the vault); it only
// sends a new one.

import { Button, Input, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, type Static, Translations } from "@earendil-works/pi-roam/v1";
import {
	DescriptionIcon,
	ErrorLine,
	LockIcon,
	type RequestFormProps,
	requestForm,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import {
	AccountKind,
	WarpgateApproval,
	type WarpgateApprovalInput,
	WarpgateTicket,
	type WarpgateTicketInput,
} from "./contract.ts";
import { messages } from "./messages.ts";

/** What the Settings part reads. */
export const SETTINGS_READ = [
	"url",
	"username",
	"hasPassword",
	"sshHost",
	"sshPort",
	"sshIdentity",
	"knownHosts",
	"tokenFile",
	"status",
] as const;

/** The form's props: the request's checked input and its empty answer. */
type Props = RequestFormProps<WarpgateApprovalInput, Static<typeof WarpgateApproval.answer>>;

/** The ticket form's props: the request's checked input and its empty answer. */
type TicketProps = RequestFormProps<WarpgateTicketInput, Static<typeof WarpgateTicket.answer>>;

export default defineFacet((_host, self) => {
	thingPage(self, AccountKind, {
		title: messages.message("kindTitle"),
		icon: DescriptionIcon,
		views: [],
		configuration: true,
		settings: { component: AccountSettings, read: SETTINGS_READ },
	});
	// One approval: the Inbox row shows the server's description; its detail shows the details and the two actions.
	requestForm(self, WarpgateApproval, WarpgateApprovalForm, {
		title: messages.message("requestTitle"),
		icon: LockIcon,
	});
	// An agent's ask for a ticket: the targets, the duration and the reason, and the two actions.
	requestForm(self, WarpgateTicket, WarpgateTicketForm, {
		title: messages.message("ticketTitle"),
		icon: LockIcon,
	});
	self.contribute(Translations, messages.translations);
});

/** The settings fields of the form. */
type Fields = {
	readonly url: string;
	readonly sshHost: string;
	readonly sshPort: string;
	readonly sshIdentity: string;
	readonly knownHosts: string;
	readonly tokenFile: string;
};

/** Where Warpgate is and its ssh settings, then the sign-in whose password goes to Pi's vault. One Save stores the
 *  settings and, when a password is typed, the sign-in too; the last status line is shown below. */
function AccountSettings({ held, readOnly }: ThingSettingsProps<typeof AccountKind, typeof SETTINGS_READ>) {
	const { url, username, hasPassword, sshHost, sshPort, sshIdentity, knownHosts, tokenFile, status } = held.data;
	const edit = readOnly ? undefined : held.can.edit;
	const action = useAction(held);
	const { t } = useMessages(messages);
	const stored: Fields = { url, sshHost, sshPort, sshIdentity, knownHosts, tokenFile };
	const [draft, setDraft] = useState<Fields>();
	const [typedUsername, setTypedUsername] = useState<string>();
	const [password, setPassword] = useState("");
	const fields = draft ?? stored;
	const change = (key: keyof Fields) => (value: string) => setDraft({ ...fields, [key]: value });
	const save = async () => {
		if (edit === undefined || action.pending) return;
		const sent: Fields = {
			url: fields.url.trim(),
			sshHost: fields.sshHost.trim(),
			sshPort: fields.sshPort.trim(),
			sshIdentity: fields.sshIdentity.trim(),
			knownHosts: fields.knownHosts.trim(),
			tokenFile: fields.tokenFile.trim(),
		};
		const saved = await action.run((ctx) => edit.setSettings(sent, ctx));
		if (saved.kind !== "done") return;
		setDraft(undefined);
		const name = (typedUsername ?? username).trim();
		if (password !== "" && name !== "") {
			const sentPassword = password;
			const result = await action.run((ctx) => edit.setCredentials({ username: name, password: sentPassword }, ctx));
			if (result.kind === "done") {
				setPassword("");
				setTypedUsername(undefined);
			}
		}
	};
	const forget = async () => {
		if (edit === undefined || action.pending) return;
		const result = await action.run((ctx) => edit.forget(ctx));
		if (result.kind === "done") setPassword("");
	};
	if (edit === undefined) {
		const shown = (value: string) => (value === "" ? "—" : value);
		return (
			<Stack align="stretch" gap="small" data-warpgate-account="">
				<Text data-warpgate-url="">{`${t("url")} : ${shown(url)}`}</Text>
				<Text>{`${t("sshHost")} : ${shown(sshHost)}`}</Text>
				<Text>{`${t("sshPort")} : ${shown(sshPort)}`}</Text>
				<Text>{`${t("sshIdentity")} : ${shown(sshIdentity)}`}</Text>
				<Text>{`${t("knownHosts")} : ${shown(knownHosts)}`}</Text>
				<Text>{`${t("tokenFile")} : ${shown(tokenFile)}`}</Text>
				<Text>{`${t("username")} : ${shown(username)}`}</Text>
				<Text>{hasPassword ? t("passwordSaved") : t("noPassword")}</Text>
				{status !== "" && <Text data-warpgate-status="">{status}</Text>}
			</Stack>
		);
	}
	return (
		<Stack align="stretch" gap="small" data-warpgate-account="">
			<Text>{t("settingsHint")}</Text>
			<Input
				aria-label={t("url")}
				data-warpgate-url-input
				onValueChange={change("url")}
				placeholder="https://warpgate.example.com"
				value={fields.url}
			/>
			<Input
				aria-label={t("sshHost")}
				data-warpgate-ssh-host
				onValueChange={change("sshHost")}
				placeholder={t("sshHost")}
				value={fields.sshHost}
			/>
			<Input
				aria-label={t("sshPort")}
				data-warpgate-ssh-port
				onValueChange={change("sshPort")}
				placeholder={t("sshPort")}
				value={fields.sshPort}
			/>
			<Input
				aria-label={t("sshIdentity")}
				data-warpgate-ssh-identity
				onValueChange={change("sshIdentity")}
				placeholder={t("sshIdentity")}
				value={fields.sshIdentity}
			/>
			<Input
				aria-label={t("knownHosts")}
				data-warpgate-known-hosts
				onValueChange={change("knownHosts")}
				placeholder={t("knownHosts")}
				value={fields.knownHosts}
			/>
			<Input
				aria-label={t("tokenFile")}
				data-warpgate-token-file
				onValueChange={change("tokenFile")}
				placeholder={t("tokenFile")}
				value={fields.tokenFile}
			/>
			<Text>{hasPassword ? t("passwordSaved") : t("noPassword")}</Text>
			<Input
				aria-label={t("username")}
				autoComplete="username"
				data-warpgate-username-input
				onValueChange={(value: string) => setTypedUsername(value)}
				placeholder={t("username")}
				value={typedUsername ?? username}
			/>
			<Input
				aria-label={t("password")}
				autoComplete="current-password"
				data-warpgate-password
				onValueChange={(value: string) => setPassword(value)}
				placeholder={t("password")}
				type="password"
				value={password}
			/>
			<Stack direction="row" gap="small">
				<Button data-warpgate-save pending={action.pending} onClick={save}>
					{t("save")}
				</Button>
				{hasPassword && (
					<Button data-warpgate-forget hierarchy="tertiary" pending={action.pending} onClick={forget}>
						{t("forget")}
					</Button>
				)}
			</Stack>
			<Text>{t("hint")}</Text>
			{status !== "" && <Text data-warpgate-status="">{status}</Text>}
			<ErrorLine text={action.error} />
		</Stack>
	);
}

/** One line of the approval's details, when it has a value. */
function Detail({ label, value }: { readonly label: string; readonly value: string }) {
	if (value === "") return null;
	return <Text data-warpgate-detail="">{`${label} : ${value}`}</Text>;
}

/** The approval's form: its details and, while it can still be answered, Refuser and Approuver une fois. */
function WarpgateApprovalForm(form: Props) {
	const { t } = useMessages(messages);
	const { input, compact, openSheet, canAnswer, pending, failed, answer, decline } = form;
	if (compact) {
		return (
			<Button data-warpgate-review="" disabled={!canAnswer || pending} onClick={openSheet}>
				{t("review")}
			</Button>
		);
	}
	return (
		<Stack align="stretch" gap={form.compact ? "small" : "medium"} data-warpgate-form="">
			<Stack align="stretch" gap="xxSmall">
				<Detail label={t("user")} value={input.username} />
				<Detail label={t("target")} value={input.target} />
				{input.kind === "session" ? (
					<>
						<Detail label={t("protocol")} value={input.protocol} />
						<Detail label={t("address")} value={input.address} />
					</>
				) : (
					<>
						<Detail label={t("duration")} value={input.duration} />
						<Detail label={t("description")} value={input.description} />
					</>
				)}
			</Stack>
			{failed ? <ErrorLine text={t("failed")} /> : null}
			{canAnswer && (
				<Stack align="end">
					<Stack align="center" direction="row" gap="small" wrap="wrap">
						<Button
							data-warpgate-refuse=""
							disabled={pending}
							hierarchy="tertiary"
							onClick={() => void decline()}
						>
							{t("refuse")}
						</Button>
						<Button data-warpgate-approve="" disabled={pending} onClick={() => void answer({})}>
							{t("approveOnce")}
						</Button>
					</Stack>
				</Stack>
			)}
		</Stack>
	);
}

/** A ticket request's form: its targets, duration and reason, and, while it can still be answered, Refuser and
 *  Approuver; answering approves the ticket in Warpgate and issues it. */
function WarpgateTicketForm(form: TicketProps) {
	const { t } = useMessages(messages);
	const { input, compact, openSheet, canAnswer, pending, failed, answer, decline } = form;
	if (compact) {
		return (
			<Button data-warpgate-ticket-review="" disabled={!canAnswer || pending} onClick={openSheet}>
				{t("review")}
			</Button>
		);
	}
	return (
		<Stack align="stretch" gap={form.compact ? "small" : "medium"} data-warpgate-ticket-form="">
			<Stack align="stretch" gap="xxSmall">
				<Detail label={t("targets")} value={input.targets.join(", ")} />
				<Detail label={t("duration")} value={input.duration} />
				<Detail label={t("reason")} value={input.reason} />
			</Stack>
			{failed ? <ErrorLine text={t("failed")} /> : null}
			{canAnswer && (
				<Stack align="end">
					<Stack align="center" direction="row" gap="small" wrap="wrap">
						<Button
							data-warpgate-ticket-refuse=""
							disabled={pending}
							hierarchy="tertiary"
							onClick={() => void decline()}
						>
							{t("refuse")}
						</Button>
						<Button data-warpgate-ticket-approve="" disabled={pending} onClick={() => void answer({})}>
							{t("approveTicket")}
						</Button>
					</Stack>
				</Stack>
			)}
		</Stack>
	);
}
