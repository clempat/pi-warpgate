# Warpgate

Warpgate approvals in Pi: an agent asks for a ticket to a Warpgate target and a person answers in Pi's Inbox; approving it approves the ticket in Warpgate and issues it. Warpgate's own pending session approvals and ticket requests show in the Inbox too.

## How it works

- **A ticket an agent asks for** (`patout.warpgate.ticket`, tools `patout__warpgate__account__request_ticket` and `...__release_ticket`): the agent calls `request-ticket({ account, targets, duration, reason })`. The call raises a request in that session's Inbox and waits for the person (`notice: false`: the parked call wakes on the settlement). On approval the plugin asks Warpgate for the ticket request as the requester user (its API token file), approves it as the saved approver user, activates it, and writes a `0600` ssh config for each target under `~/.local/share/pi-warpgate/tickets/<session>/` (with `<target>.ticket_id`). The tool answers `{ tickets: [{ target, config, command }], problems }`: `command` is the `ssh -F <config> warpgate-ticket-<target>` prefix to use; the ticket secret is never in the answer. A refusal or an unanswered request (60 minutes) asks nothing of Warpgate. `release-ticket` deletes the session's tickets in Warpgate and removes their configs.
- **The targets** (`...__list_targets`): `list-targets({ account })` answers `{ targets: [{ target, kind }] }`, the targets Warpgate lets the requester user ask a ticket for (`GET /@warpgate/api/ticket-request-targets`). It reads only: nobody is asked.
- **Warpgate's own pending items** (`patout.warpgate.approval`): the server loop (every 4 s) lists the session approvals and the pending ticket requests and raises one request per pending item in the Pi workspace, keyed so a poll never duplicates one. Ticket requests whose description starts with `[pi:` are a Pi session's own ask and are left to that call. On an answer the loop calls Warpgate's decide endpoints (approve a session with scope `Once`, or reject/deny it).
- **The account** (`patout.warpgate.account`, one seeded thing named "Warpgate"): the settings, the approver user name and the last status line in its state; the password in Pi's vault (Secrets). The password is only used to make the plugin's own API token for that user (label "Pi Roam", a year at most or Warpgate's `max_api_token_duration_seconds`), sent as `X-Warpgate-Token`; older tokens of that label are dropped. The account file is `~/.local/share/pi-warpgate/account.json` (0600: address, settings, user name, vault token, status; never the password).

## Setup

1. **Warpgate: two users, least privilege.**
   - **Approver** (the saved sign-in, e.g. `pi-approvals`): a Warpgate user with an admin role that only lets it approve sessions and manage ticket requests (Sessions View, Approve Sessions, Ticket Requests Manage). It needs a password. Keep its allowed network ranges to where Pi (or the proxy in front of Warpgate) connects from.
   - **Requester** (e.g. `pi-agent`): a regular user without admin roles, allowed to reach Warpgate from the machine Pi runs on. Give it an API token (expires within a year) and keep the token in a file only the user running Pi can read (mode 0600; default `~/.ssh/warpgate_api_token`).
   - **Warpgate parameters**: self-service tickets on; auto-approve of existing access off; show all targets on (for a requester without role grants); on the targets, require ticket approval and do not grant the requester a role on them; durations and target lists as you want. With auto-approve left on, the plugin deletes the auto-approved ticket and reports it instead of using it.
2. **Reach the admin API.** The plugin calls Warpgate's admin API from the machine Pi runs on, authenticated by the approver's API token (`X-Warpgate-Token`). If a reverse proxy stands in front of Warpgate and hides `/@warpgate/admin/*` (or `/_warpgate/admin/*`) from that machine for cookie sessions, let token-bearing requests through: with Caddy, add `header !X-Warpgate-Token` to the matcher that blocks them, so a request without the header stays refused. Warpgate checks the token itself and limits it to that user's admin roles.
3. **Install the plugin** in Pi: on the Plugins page, add `git:github.com/clempat/pi-warpgate@v0.3.0`, or run `pi-roam plugin install git:github.com/clempat/pi-warpgate@v0.3.0` with Pi running. Turn it on.
4. **Settings of the "Warpgate" thing** (Global): the Warpgate address (`https://warpgate.example.com`); the SSH host, port, identity file, known_hosts file and requester token file the tickets use (each has a default); the approver user name and password. Save.
5. Watch the status line: the API token made for the approver, then one line per pending item and answer.

### Settings and defaults

| Setting | Meaning | Empty or default |
| --- | --- | --- |
| Warpgate address | Base URL of Warpgate | must be set |
| SSH host | Host the ticket's ssh config names | Host of the Warpgate address |
| SSH port | Port in the ticket's ssh config | `2222` |
| SSH identity file | Private key that logs in to Warpgate for the requester user | `~/.ssh/id_ed25519` |
| known_hosts file | File holding Warpgate's SSH host key | `~/.ssh/known_hosts` |
| Requester API token file | File with the requester user's API token | `~/.ssh/warpgate_api_token` |

`~` stands for the home folder of the user Pi runs as.

## Sharing one Warpgate account between several Pis

Avoid it. Two Pis that save the same Warpgate user each list and can answer every pending session approval and ticket request that user may see (the plugin hides nothing per Pi), and each drops the other's "Pi Roam" API token when it makes its own (a token is re-made on a 401, so it recovers, but the two keep replacing each other). Use one Pi per Warpgate approver user, or expect them to overlap.

## Security notes

- Approval happens only in Pi's Inbox (or Warpgate's own pages): requests are answered by people with Admin at the place the request lives, never by agents. The plugin offers no tool to approve.
- For an agent's ticket ask, the targets, duration and reason the person reads on the card are the values the tool call asked for and the values the plugin sends to Warpgate after the answer.
- The ticket's ssh config (0600, in a folder per session) holds the ticket secret; the tool's answer does not. Releasing the ticket deletes it in Warpgate and removes the files.
- The plugin keeps the approver password in Pi's vault, the approver API token only in memory, and reads the requester token from the configured file: keep that file to the user running Pi.
- Use different Warpgate users for the approver and the requester, and give the approver no access role on the targets (admin only), so it cannot open them by itself.

## Test

1. In a session on the machine Pi runs on, call the tool `patout__warpgate__account__request_ticket` (in a script: `tools.patout__warpgate__account__request_ticket({ account, targets: ["example-target"], duration: "10m", reason: "test" })`): the request shows under the call and in the Inbox (Waiting for me).
2. Approve it: the tool answers the ssh config and the command; `ssh -F <config> warpgate-ticket-example-target id` works until the duration ends. Refuse another: the tool fails and Warpgate has no trace of it.
3. `release-ticket` for that target: the ticket is gone in Warpgate and the files are removed.
4. A request raised in Warpgate itself (an SSH session that needs an approval, or a ticket request sent through Warpgate's API) shows in the Inbox from the loop; answering there approves or refuses it in Warpgate.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```

## License

MIT, see [LICENSE](LICENSE).
