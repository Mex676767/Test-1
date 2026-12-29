# Blast history

The Blast tab includes a history search by `/chats/` link or chat ID, scoped to the connected LiveChat workspace. It shows 100 entries per page, newest first, with a Load older entries button. Times display in Asia/Kuala_Lumpur.

The `blast-audit` endpoint uses a `BLAST_AUDIT` KV binding if configured, otherwise the existing `UNKNOWN_TICKS` binding. Entries use a separate `blast-audit:` prefix and expire after 90 days.

Since widget release 20261230-1 the client sends its lines in groups (`append_group`, up to 1,000 lines or 150 chats): one KV entry `blast-audit:group:<account>:…` per group, with a short mark per chat in its metadata so that a search opens only the groups with that chat. A group is sent when it is full, after 10 minutes, and when the run pauses, stops or ends. Unsent lines are also kept in the browser and survive a reload. The time of a line comes from the client (how long ago it was); the agent comes from the verified login. Older entries of one line each are still written by widgets that were not refreshed, and are still found.

 No new binding is required when UNKNOWN_TICKS is already configured. KV is eventually consistent: recent writes can take time to appear in searches.

Writing requires a verified LiveChat token. Reading requires the existing SCAN_KEY admin key in x-scan-key, enforced by the server. Agent tokens alone cannot read history. The viewer is in the Blast tab; history remains admin-only and the key is entered as a password and never persisted in browser storage. Stored identity comes from verification, not a caller-supplied name. Only whitelisted event metadata is saved; tokens, message bodies, image data and raw API errors are never stored.

The client reports logical action attempts and outcomes for sending, reopening, closing and agent membership changes, plus ongoing-chat skips. The API wrapper may retry a logical action internally; these are not individual HTTP-request audit records. Accepted means an API response succeeded or an existing message was found during recovery. Failed or unknown is deliberately inconclusive because a request can succeed while its response is lost. An unmatched attempt may indicate a reload, interruption or missing audit write.

The queued thread ID is the thread in the input link; LiveChat mutations operate on the chat ID and can affect its current thread. These records are client-reported activity, not independently verified LiveChat request logs. They cannot prove what happened before deployment or recover older browser logs.

Audit writes run beside the delivery, have a bounded timeout and do not cause message retries. A group that cannot be saved is tried again 10 minutes later and at the end of the run. A visible warning reports audit failures; delivery continues, so this history is best effort. The existing recovery journal and duplicate-message protections remain in use.

Deployment includes widget release and Blast script version 20261230-1. Agents need to refresh the widget after deployment. No Durable Object change is needed.

Agent, action, result, Malaysia date range and ID filters apply to loaded entries. Load older entries to search further back. CSV exports filtered rows. Clear & lock removes the admin key and loaded history from the viewer.
