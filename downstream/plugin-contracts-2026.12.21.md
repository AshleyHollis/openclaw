# Downstream plugin contracts for OpenClaw 2026.12.21

These extensions are specific to the downstream host. Check availability before use.

## Source-bound Workboard creation

Authenticated plugin requests that declare Gateway method dispatch may use
`dispatchGatewayMethod` from `openclaw/plugin-sdk/gateway-method-runtime` with
`sessionTranscriptSource` when the dispatch function advertises
`sessionTranscriptSourceAdmissionVersion: 1`. It is a host-only option for
`workboard.cards.create` containing the exact transcript selection and a
synchronous invocation authority check. The card must identify the same agent
and session. The Gateway rechecks read access and the exact transcript entry
through the destination card commit. This path requires SQLite. Request JSON
cannot carry the source authority.

Use `stableStringify` from `openclaw/plugin-sdk/json-store` when an existing
stored intent uses the same deterministic string format.

## Session lifecycle and transcript import

**Durable lifecycle protection (downstream host extension).** A trusted plugin can claim
`lifecycleProtection: { owner, sessionKey, sessionId }` on an existing durable session.
Use an opaque, nonempty ownership token prefixed by the trusted plugin ID (for
example, `plugin-id:revision`) for `owner` and the exact canonical key and current ID.
While this pair matches, the host refuses native archive and delete and preserves the
row during retention and missing-history cleanup, even after restart without the plugin.
Reset remains available. A replacement ID or copied key does not inherit protection.
The claim grants no access to the session or its history.

Use `prepareSessionEntryPatch` with `preserveActivity: true`, `requireWriteSuccess: true`
and no fallback. In `prepare`, check the existing row, current ID and any existing claim.
Refuse another owner or a mismatched pair. Return the claim to acquire it or
`{ lifecycleProtection: undefined }` to release your exact claim. An authorized repair
can also clear `archivedAt`, `archivedBy` and `archiveReason` in the same patch.
Preparation runs outside the database transaction. The writer compares the snapshot
before commit. Check the returned row and fail closed on a missing or changed session.
Ownership is cooperative among trusted store writers. Gateway clients cannot set or
clear this field through `sessions.patch`.

Historical importers can call `redactSessionTranscriptMessage(message, config)` on a prepared message before authorizing its append. It returns a detached JSON projection using native transcript normalization and structured secret redaction. The default privacy rules still apply when logging redaction is off, and supplied `config.logging.redactPatterns` add operator rules. The root `idempotencyKey` retains its exact string value for append identity. The preview grants no append authority and makes no storage changes.

## Session authority and scheduled jobs

When `requiresSessionReadTarget` is true, session-derived reads require an
admitted native Session target. Use it to withhold unscoped inventories and
summaries from roles with a Session boundary. A false value does not replace
the scopes or a resource's own access checks.
A Session-bound write registered as `operator.admin` retains the administrator
scope. It requires an authenticated profile and cannot use `allowOwnSessionScope`.

For a read method, use `scope: "operator.read"` with
`sessionAccess: { mode: "read" }` to admit `operator.sessions.read` on the
exact Session. A method that also serves a workspace inventory can set
`optional: true` in its read declaration. Without a `sessionKey`, the router
requires the broad read scope and supplies no Session authority. Apply the
caller's workspace and role restrictions before returning unscoped data.

When an authenticated write handler resolves the Session from a durable record
instead of request parameters, use the request authority's
`withSessionManagement({ sessionKey, sessionId }, use)` callback. The callback
receives the native management guard for that exact Session. Check that guard
at the actual commit. The router keeps management access independent of Chat
send policy and releases the borrowed grant when the callback finishes.

Use `getWithRevision(id)` to read an exact job and its opaque `configRevision`.
It returns `undefined` when the job is absent. Pass the revision to
`updateWithRevision(id, patch, expectedConfigRevision)` to apply a conditional
update and receive the new snapshot. A stale revision raises
`CronJobConfigRevisionConflictError` and leaves the job unchanged. Both methods
are optional on older hosts.

## Conversation identity

A V2 tool can use `runtimeContext.readCurrentConversationIdentity` during an
admitted direct Control UI turn from an individually verified operator with
Conversation read access. The callback returns the exact current
`{ profileId, sessionKey, sessionId }` admitted by the host. The resource owner
still decides access to any linked records. The callback is absent on older
hosts, shared-token turns without individual identity, publicly shared
transcripts, and turns without direct admission to an exact existing
Conversation. A retained callback cannot run outside its original invocation. Call
it again before returning data from an awaited read to check invocation lifetime.
Creating a public share waits for an explicit request after the Conversation's
active work settles. A public share includes existing transcript messages.

## Integration notes

The fork retains its workflows and downstream build controls from main.
Upstream now accepts a database handle in readSessionGenerationIdsForKeys.
Attachment reads own failedWorkContext, so the old presentation field is not required.
