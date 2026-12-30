## [Unreleased]

### Added

- `list-targets`: agents read the names and kinds of the targets a ticket can be asked for
  (`GET /@warpgate/api/ticket-request-targets`, as the requester user) instead of guessing them.
- A ticket Warpgate refuses says why in `problems` ("HTTP 400: Target not found"), not only the status.

### Fixed

- A Pi that ran an earlier 0.2.0 build refused the plugin's requests ("incompatible request declaration"): both request
  types are version 2 now. Going back to a build with version 1 is refused by Pi for the same reason.

## [0.2.0]

### Added

- Agents ask for a ticket in Pi: the account's `request-ticket` tool raises a ticket request from its call (the card
  shows under the call and in the Inbox) and waits for the person's answer (60 minutes at most); approving it asks
  Warpgate for the ticket as the requester user, approves it as the saved approver user, activates it and writes the
  session's `0600` ssh config. `release-ticket` deletes the session's tickets. Its settlement wakes the parked call
  (`RequestSettled`), no status entry of its own.
- Settings for the Warpgate address, the SSH host, port, identity file, known_hosts file and the requester's API token
  file; the defaults are neutral (`~/.ssh/id_ed25519`, `~/.ssh/known_hosts`, `~/.ssh/warpgate_api_token`, port 2222).
- The admin API is called with the plugin's own API token (`X-Warpgate-Token`, label "Pi Roam"), made from the saved
  user name and password, so a reverse proxy in front of Warpgate can let token-bearing requests through where a
  cookie session is refused. The sync loop skips ticket requests a Pi session's tool raised (`[pi:` descriptions).

## [0.1.0]

### Added

- First version: Warpgate's pending session approvals and ticket requests raised as requests in Pi's Inbox; answering
  approves once or refuses in Warpgate. The Warpgate sign-in is saved in Settings (password in Pi's vault).
