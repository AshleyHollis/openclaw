import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import { deleteSessionEntryRows } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import * as entryPatch from "../../config/sessions/session-entry-patch.js";
import * as facts from "../../config/sessions/session-entry-read-facts.js";
import * as authoritative from "../../config/sessions/session-entry-read-runtime.js";
import { resolveSessionPublicShare as validGrant } from "../../config/sessions/session-public-share.js";
import * as sharingStore from "../../config/sessions/session-sharing-store.js";
import { readSessionMembersInWorker } from "../../config/sessions/session-sharing-store.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import * as lifecycle from "../../sessions/session-controller.lifecycle.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as publication from "../session-publication-grant.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { resolveSessionMutationAuthorization } from "../session-sharing.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";
import { sessionSharingHandlers } from "./sessions-sharing.js";
import { identifiedClient, sessionSharingTestContext } from "./sessions-sharing.test-support.js";
import type { RespondFn } from "./types.js";

afterEach(() => vi.restoreAllMocks());

type PatchAction = "visibility" | "publicShare";

function withFixture(run: (value: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, async () => run(await fixture()));
}

async function fixture() {
  await captureRuntimeConfigAsyncReader()();
  const scope = { agentId: "main", sessionKey: "agent:main:sharing-patch-worker" };
  const sessionId = "sharing-patch-worker";
  await upsertSessionEntryCore(scope, {
    sessionId,
    updatedAt: 1,
    createdActor: { type: "human", source: "profile", id: "owner" },
  });
  await closeOpenClawAgentDatabasesAsync();
  const client = identifiedClient("owner");
  const context = sessionSharingTestContext(vi.fn());
  await initializeSessionReadContext(context);
  return {
    scope,
    sessionId,
    client,
    context,
    async call(
      action: PatchAction,
      patch: Record<string, unknown> = action === "visibility"
        ? { visibility: "draft" }
        : { enabled: true },
      respond = vi.fn<RespondFn>(),
    ) {
      const method = `session.${action}.set` as const;
      const params = {
        ...scope,
        ...(method === "session.publicShare.set" ? { expectedSessionId: sessionId } : {}),
        ...patch,
      };
      await getSessionRowProjection(context)!.prepareSelection();
      const { authorization, error } = resolveSessionMutationAuthorization({
        client,
        context,
        method,
        requestParams: params,
      });
      expect(error).toBeNull();
      await sessionSharingHandlers[method]!({
        req: { type: "req", id: "sharing-patch", method, params },
        params,
        client,
        context,
        isWebchatConnect: () => true,
        sessionMutationAuthorization: authorization,
        respond,
      });
      return respond;
    },
  };
}

it("publishes sharing changes without caller-thread SQLite", () =>
  withFixture(async (f) => {
    const sql = observeMainThreadSql();
    try {
      for (const visibility of ["draft", "shared"]) {
        const response = await f.call("visibility", { visibility });
        const expected = { ok: true, sessionKey: f.scope.sessionKey, visibility };
        expect(response).toHaveBeenCalledWith(true, expected, undefined);
        expect((await readSessionMembersInWorker(f.scope)).entry?.visibility).toBe(visibility);
      }
      for (const enabled of [true, true, false]) {
        const response = await f.call("publicShare", { enabled });
        expect(response.mock.calls[0]?.[0]).toBe(true);
        const stored = (await readSessionMembersInWorker(f.scope)).entry?.publicShare;
        expect(stored).toEqual(
          enabled
            ? expect.objectContaining({ sessionId: f.sessionId, id: expect.any(String) })
            : undefined,
        );
      }
      sql.expectIdle();
    } finally {
      sql.restore();
    }
  }));

it("defers a new public share while the exact Conversation has admitted work", () =>
  withFixture(async (f) => {
    const startWork = () =>
      lifecycle.beginSessionEffect({
        scope: "agent:main",
        identities: [f.scope.sessionKey, f.sessionId],
        agentId: f.scope.agentId,
        assertAllowed: () => {},
      });
    const working = await startWork();
    try {
      const response = await f.call("publicShare");
      expect(response).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
      expect((await readSessionMembersInWorker(f.scope)).entry?.publicShare).toBeUndefined();
    } finally {
      working.release();
      await working.released;
    }
    expect((await f.call("publicShare")).mock.calls[0]?.[0]).toBe(true);
    const publicWork = await startWork();
    try {
      expect((await f.call("publicShare", { enabled: false })).mock.calls[0]?.[0]).toBe(true);
      expect((await readSessionMembersInWorker(f.scope)).entry?.publicShare).toBeUndefined();
    } finally {
      publicWork.release();
      await publicWork.released;
    }
  }));

it("rolls back session.visibility.set when sharing is disabled at the worker commit grant", () =>
  withFixture(async (f) => {
    const before = await readSessionMembersInWorker(f.scope);
    let reachedCommit = false;
    sqliteWorkerOwnerProbe.admission(admission, (request, grant, admit) => {
      if (
        request.stage === "commit" &&
        isRecord(request.facts) &&
        isRecord(request.facts.publication) &&
        request.facts.publication.kind === "session-entry-patch-committed"
      ) {
        reachedCommit = true;
        f.context.getRuntimeConfig().session = { sharing: { drafts: false } };
      }
      admit(request, grant);
    });
    await expect(f.call("visibility")).rejects.toThrow();
    expect(reachedCommit).toBe(true);
    expect(await readSessionMembersInWorker(f.scope)).toEqual(before);
    expect(f.context.broadcast).not.toHaveBeenCalled();
  }));

it.each(["revoked grant", "deleted row", "replaced generation"] as const)(
  "withholds a committed public-share token if %s authority is revoked during lifecycle cleanup",
  (revoked) =>
    withFixture(async (f) => {
      await readSessionMembersInWorker(f.scope);
      const run = lifecycle.runSessionMutation;
      let acknowledgedShareId: string | undefined;
      vi.spyOn(lifecycle, "runSessionMutation").mockImplementationOnce(async (params) => {
        const result = await run(params);
        const committed = (await readSessionMembersInWorker(f.scope)).entry?.publicShare;
        expect(committed?.sessionId).toBe(f.sessionId);
        acknowledgedShareId = committed?.id;
        if (revoked === "deleted row") {
          runOpenClawAgentWriteTransaction(
            (database) => deleteSessionEntryRows(database, f.scope.sessionKey),
            f.scope,
          );
        } else {
          await upsertSessionEntryCore(
            f.scope,
            revoked === "revoked grant"
              ? { publicShare: undefined }
              : { sessionId: "replacement-session" },
          );
        }
        return result;
      });
      const respond = vi.fn<RespondFn>();
      const refusal = {
        "revoked grant": "session publication changed before sharing response",
        "deleted row": "Session access facts are unavailable",
        "replaced generation": "Session access facts are unavailable",
      }[revoked];
      await expect(f.call("publicShare", undefined, respond)).rejects.toThrow(refusal);
      expect(acknowledgedShareId).toEqual(expect.any(String));
      expect(respond).not.toHaveBeenCalled();
      const entry = loadSessionEntry(f.scope);
      if (revoked === "deleted row") {
        expect(entry).toBeUndefined();
      } else if (revoked === "revoked grant") {
        expect(entry).toMatchObject({ sessionId: f.sessionId });
        expect(entry).not.toHaveProperty("publicShare");
      } else if (revoked === "replaced generation") {
        expect(entry).toMatchObject({ sessionId: "replacement-session" });
      }
    }),
);

it.each(["visibility", "publicShare"] as const)(
  "refuses session.%s.set after a session reset between preparation and commit",
  (action) =>
    withFixture(async (f) => {
      const patch = entryPatch.patchSessionEntryInWorker;
      vi.spyOn(entryPatch, "patchSessionEntryInWorker").mockImplementation((params) =>
        patch({
          ...params,
          async prepare(snapshot) {
            const prepared = await params.prepare(snapshot);
            const replacement = { ...loadSessionEntry(f.scope)!, sessionId: "replacement-session" };
            replaceSessionEntrySync(f.scope, replacement);
            return prepared;
          },
        }),
      );
      await expect(f.call(action)).rejects.toThrow();
      const entry = loadSessionEntry(f.scope);
      expect(entry).toMatchObject({
        sessionId: "replacement-session",
        createdActor: { id: "owner" },
      });
      expect(entry).not.toHaveProperty("visibility");
      expect(entry).not.toHaveProperty("publicShare");
      expect(f.context.broadcast).not.toHaveBeenCalled();
    }),
);

it.each(["revocation", "replacement"] as const)(
  "withholds publication after %s during the final worker read",
  (change) =>
    withFixture(async (f) => {
      const read = sharingStore.readSessionMembersInWorker;
      let intercepted = false;
      vi.spyOn(sharingStore, "readSessionMembersInWorker").mockImplementation(async (...args) => {
        const snapshot = await read(...args);
        if (snapshot.entry?.publicShare) {
          intercepted = true;
          if (change === "revocation") {
            f.client.invalidated = true;
          } else {
            await upsertSessionEntryCore(f.scope, { sessionId: "replacement-session" });
          }
        }
        return snapshot;
      });
      const respond = vi.fn<RespondFn>();
      await expect(f.call("publicShare", undefined, respond)).rejects.toThrow();
      expect(intercepted).toBe(true);
      expect(respond).not.toHaveBeenCalled();
    }),
);

for (const path of ["cached", "worker"] as const) {
  it.each(["control", "caller", "delete", "replace", "invalidate", "revoke", "rotate"] as const)(
    `${path} publication window %s`,
    (mode) =>
      withFixture(async (f) => {
        const notify = vi.spyOn(publication, "notifyPublicSessionPublished");
        const real = authoritative.readSessionEntryReadOnlyInWorker;
        const retained = facts.readSessionEntryWithRetainedFacts;
        const mutation = lifecycle.runSessionMutation;
        let phase = 0,
          active = false,
          fetched = false;
        vi.spyOn(lifecycle, "runSessionMutation").mockImplementation(async (params) => {
          if (params.diagnosticLabel === "sharing") {
            phase++;
          }
          return mutation(params);
        });
        let hits = 0,
          verified = false,
          pending = false;
        const respond = vi.fn<RespondFn>();
        vi.spyOn(authoritative, "readSessionEntryReadOnlyInWorker").mockImplementation(
          async (...args) => {
            if (phase !== 2 || args[0].sessionKey !== f.scope.sessionKey || !args[1]) {
              return real(...args);
            }
            active = true;
            try {
              return await real(...args);
            } finally {
              active = false;
            }
          },
        );
        vi.spyOn(facts, "readSessionEntryWithRetainedFacts").mockImplementation(
          async (db, scope, read) => {
            if (!active || scope.sessionKey !== f.scope.sessionKey) {
              return retained(db, scope, read);
            }
            let called = false;
            const fetchEntry = () => {
              called = true;
              return read();
            };
            const result =
              path === "worker" ? await fetchEntry() : await retained(db, scope, fetchEntry);
            const snapshot = result.ok ? result.value : undefined;
            const grant = validGrant(snapshot);
            if (!snapshot || !grant) {
              return result;
            }
            fetched = called;
            hits++;
            pending =
              respond.mock.calls.length === 0 &&
              snapshot.sessionId === f.sessionId &&
              !f.client.invalidated;
            if (mode === "caller") {
              f.client.invalidated = true;
            }
            if (mode === "delete") {
              runOpenClawAgentWriteTransaction(
                (writer) => deleteSessionEntryRows(writer, f.scope.sessionKey),
                f.scope,
              );
            }
            if (mode === "replace") {
              await upsertSessionEntryCore(f.scope, { sessionId: "synthetic-replacement" });
            }
            if (mode === "invalidate") {
              await upsertSessionEntryCore(f.scope, { publicShare: { ...grant, createdAt: -1 } });
            }
            if (mode === "revoke") {
              await upsertSessionEntryCore(f.scope, { publicShare: undefined });
            }
            if (mode === "rotate") {
              await upsertSessionEntryCore(f.scope, {
                publicShare: publication.prepareSessionPublicShareGrant(
                  Object.assign({}, snapshot, { publicShare: undefined }),
                  f.scope.sessionKey,
                ),
              });
            }
            const live = loadSessionEntry(f.scope),
              current = validGrant(live);
            verified =
              mode === "delete"
                ? !live
                : mode === "replace"
                  ? live?.sessionId === "synthetic-replacement" && !current
                  : live?.sessionId === f.sessionId &&
                    (mode === "rotate"
                      ? current !== undefined && current.id !== grant.id
                      : mode === "revoke" || mode === "invalidate"
                        ? !current
                        : current?.id === grant.id &&
                          Boolean(f.client.invalidated) === (mode === "caller"));
            return result;
          },
        );
        const rejected = await f.call("publicShare", undefined, respond).then(
          () => false,
          () => true,
        );
        const response = respond.mock.calls[0];
        const payload = response?.[1];
        const issued =
          isRecord(payload) && isRecord(payload.publicShare) && Boolean(payload.publicShare.token);
        expect(fetched).toBe(path === "worker");
        expect(notify).toHaveBeenCalledTimes(mode === "control" ? 1 : 0);
        expect([hits, pending, verified]).toEqual([1, true, true]);
        expect([rejected, respond.mock.calls.length, Boolean(response?.[0]), issued]).toEqual(
          mode === "control" ? [false, 1, true, true] : [true, 0, false, false],
        );
      }),
  );
}
