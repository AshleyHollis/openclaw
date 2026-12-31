import { randomUUID } from "node:crypto";
import {
  normalizeWorkboardSessionsBoardSpec,
  type WorkboardCard,
  type WorkboardMetadata,
  type WorkboardExecution,
  type WorkboardResultReviewRequest,
} from "@openclaw/workboard-contract";
import {
  runEngineStoreReadSnapshot,
  type DatabaseEngineInput,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import {
  assertTransactionUsable,
  executeSqliteQueryTakeFirstSync,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  runSqliteImmediateTransactionSync,
  type SqliteWorkerTransactionOptions,
  type SynchronousSqliteCallback,
  sqliteStringSet,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { definedFields } from "../record-fields.js";
import type {
  PersistedWorkboardAttachment,
  PersistedWorkboardBoard,
  PersistedWorkboardCard,
  PersistedWorkboardNotificationSubscription,
  WorkboardCardStore,
  WorkboardCardReadScope,
  WorkboardCardStatsAggregate,
  WorkboardKeyedStore,
  WorkboardOwnerClaimResult,
  WorkboardOwnerSlot,
  WorkboardPersistence,
  WorkboardResultReviewStore,
  WorkboardSourceCardInput,
  WorkboardSourceCardResult,
  WorkboardSubscriptionStore,
} from "./persistence-types.js";
import { readResultReviewRecord } from "./result-review-record.js";
import {
  blobToBase64,
  findCardIdsByPrefix,
  jsonValue,
  loadCardChildRows,
  numberValue,
  parseJson,
  readAttachment,
  readCard,
  requiredNumber,
  requiredString,
  stringValue,
  type Row,
  type WorkboardCardDatabase,
} from "./sqlite-store-records.js";
import {
  createWorkboardDatabase,
  ensureWorkboardResultReviewSchema,
  ensureWorkboardSourceSchema,
  type WorkboardSqlConnection,
} from "./sqlite-store-schema.js";
import { readSessionLinkedCardIds } from "./sqlite-store-session-links.js";
import { WorkboardSqliteSessionsBoardStore } from "./sqlite-store-sessions-board.js";
import { bindNull, insertCard, prepareWorkboardUpsert } from "./sqlite-store-write.js";
import { assertWorkboardStatusHolds } from "./status-holds.js";
import {
  appendEvent,
  cardParentIds,
  dependencyLinks,
  dependencyTargetStatus,
  dependsOnCard,
  isActiveDependencyTarget,
  updateEvent,
} from "./store-card-helpers.js";
import {
  MAX_CARD_EVENTS,
  MAX_CARD_METADATA_BYTES,
  MAX_WORKER_CONTEXT_PARENTS,
  MAX_WORKER_CONTEXT_RECENT_CARDS,
  workboardCardConsumesOwnerSlot,
  workboardCardSlotOwner,
} from "./store-constants.js";

type SyncStore<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => R : never;
};
export type WorkboardSqliteKernel = {
  [K in keyof Omit<WorkboardPersistence, "resultReviews">]: SyncStore<
    Omit<WorkboardPersistence[K], "registerSource">
  >;
} & {
  registerSource(input: WorkboardSourceCardInput): WorkboardSourceCardResult;
  assertSettled(this: void): void;
  resultReviews: SyncStore<WorkboardResultReviewStore>;
  close(this: void): void;
  withWriteTransaction<T, CommitResult = void>(
    operation: SynchronousSqliteCallback<T>,
    options?: SqliteWorkerTransactionOptions<CommitResult>,
  ): T;
};

function keyedEntries<T>(rows: Iterable<Row>, read: (row: Row) => T) {
  return Array.from(rows, (row) => ({
    key: requiredString(row, "id"),
    value: read(row),
  }));
}

function withSourceLinks(
  card: WorkboardCard,
  links: ReturnType<typeof dependencyLinks>,
  now: number,
) {
  const metadata = { ...card.metadata, links };
  // Never evict existing attachments or proof to make a linked create fit.
  if (Buffer.byteLength(JSON.stringify(metadata), "utf8") > MAX_CARD_METADATA_BYTES) {
    throw new Error("card metadata cannot retain dependency links.");
  }
  const next = { ...card, metadata, updatedAt: Math.max(now, card.updatedAt + 1) };
  next.events = appendEvent(next, updateEvent(card, next), next.updatedAt);
  return next;
}

class WorkboardSqliteCardStore implements SyncStore<Omit<WorkboardCardStore, "registerSource">> {
  constructor(private readonly db: WorkboardSqlConnection) {}

  private matchesUpdatedAt(key: string, expectedUpdatedAt: number): boolean {
    const current = executeSqliteQueryTakeFirstSync(
      this.db,
      getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
        .selectFrom("workboard_cards")
        .select("updated_at")
        .where("id", "=", key),
    );
    return current !== undefined && numberValue(current, "updated_at") === expectedUpdatedAt;
  }

  private hasResultReviewSchema(): boolean {
    if (!("location" in this.db)) {
      throw new Error("Result review persistence requires SQLite.");
    }
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'workboard_result_reviews'",
        )
        .get(),
    );
  }

  private validatePayload(key: string, value: PersistedWorkboardCard): void {
    if (value.version !== 1 || value.card.id !== key) {
      throw new Error("invalid workboard card payload");
    }
  }

  private executeReviewWrite(query: {
    compile(): { sql: string; parameters: readonly unknown[] };
  }): void {
    const compiled = query.compile();
    this.db.prepare(compiled.sql).run(...compiled.parameters.map(bindNull));
  }

  private getResultReviewRow(id: string) {
    if (!this.hasResultReviewSchema()) {
      return undefined;
    }
    return executeSqliteQueryTakeFirstSync(
      this.db,
      getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
        .selectFrom("workboard_result_reviews")
        .selectAll()
        .where("id", "=", id),
    );
  }

  getResultReview(id: string): WorkboardResultReviewRequest | undefined {
    const row = this.getResultReviewRow(id);
    return row ? readResultReviewRecord(parseJson(requiredString(row, "request_json"))) : undefined;
  }

  listResultReviews(scope: {
    tenant: string;
    boardId: string;
    cardId: string;
  }): WorkboardResultReviewRequest[] {
    if (!this.hasResultReviewSchema()) {
      return [];
    }
    const rows = iterateSqliteQuerySync(
      this.db,
      getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
        .selectFrom("workboard_result_reviews")
        .select("request_json")
        .where("tenant", "=", scope.tenant)
        .where("board_id", "=", scope.boardId)
        .where("card_id", "=", scope.cardId)
        .orderBy("created_at", "asc")
        .orderBy("id", "asc"),
    );
    return Array.from(rows, (row) =>
      readResultReviewRecord(parseJson(requiredString(row, "request_json"))),
    );
  }

  private saveResultReview(
    request: WorkboardResultReviewRequest,
    resolutionExpectedUpdatedAt?: number,
  ): void {
    const row = {
      id: request.id,
      tenant: request.tenant,
      board_id: request.boardId,
      card_id: request.cardId,
      status: request.status,
      revision: request.revision,
      created_at: request.createdAt,
      request_json: JSON.stringify(request),
      ...(resolutionExpectedUpdatedAt === undefined
        ? {}
        : { resolution_expected_updated_at: resolutionExpectedUpdatedAt }),
    };
    this.executeReviewWrite(
      getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
        .insertInto("workboard_result_reviews")
        .values(row)
        .onConflict((oc) => oc.column("id").doUpdateSet(row)),
    );
  }

  private withdrawResultReviews(cardId: string, now: number): void {
    if (!("location" in this.db) || !this.hasResultReviewSchema()) {
      return;
    }
    const rows = iterateSqliteQuerySync(
      this.db,
      getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
        .selectFrom("workboard_result_reviews")
        .select("request_json")
        .where("card_id", "=", cardId)
        .where("status", "=", "pending"),
    );
    // Collect before updating the indexed selection.
    const requests = Array.from(rows, (row) =>
      readResultReviewRecord(parseJson(requiredString(row, "request_json"))),
    );
    for (const request of requests) {
      this.saveResultReview({
        ...request,
        status: "withdrawn",
        revision: request.revision + 1,
        resolvedAt: now,
      });
    }
  }

  private replaceCard(card: WorkboardCard): void {
    if (card.status === "done" || card.metadata?.archivedAt) {
      this.withdrawResultReviews(card.id, card.updatedAt);
    }
    insertCard(this.db, card);
  }

  registerWithResultReview(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
    request: WorkboardResultReviewRequest,
  ): false | { card: WorkboardCard; inserted: boolean } {
    this.validatePayload(key, value);
    if (
      request.schemaVersion !== 1 ||
      !request.id ||
      !request.sessionKey ||
      !request.runId ||
      request.cardId !== key ||
      request.status !== "pending" ||
      request.revision !== 1 ||
      request.boardId !== (value.card.metadata?.automation?.boardId ?? "default") ||
      request.tenant !== (value.card.metadata?.automation?.tenant ?? "") ||
      value.card.status !== "review" ||
      value.card.metadata?.archivedAt ||
      request.resolvedAt !== null ||
      request.expiresAt !== null ||
      ![request.completionIntent, request.requestRevision, request.resultDigest].every((digest) =>
        /^[a-f0-9]{64}$/.test(digest),
      )
    ) {
      throw new Error("invalid result review registration");
    }
    if (!("location" in this.db)) {
      throw new Error("Result review persistence requires SQLite.");
    }
    const db = this.db;
    return runSqliteImmediateTransactionSync(db, () => {
      ensureWorkboardResultReviewSchema(db);
      const existing = this.getResultReview(request.id);
      if (existing) {
        if (
          existing.completionIntent !== request.completionIntent ||
          existing.tenant !== request.tenant ||
          existing.boardId !== request.boardId ||
          existing.cardId !== request.cardId ||
          existing.sessionKey !== request.sessionKey ||
          existing.runId !== request.runId
        ) {
          throw new Error("result review immutable intent changed");
        }
        const card = this.lookup(key)?.card;
        if (!card) {
          throw new Error("result review card no longer exists");
        }
        if (
          (card.metadata?.automation?.tenant ?? "") !== existing.tenant ||
          (card.metadata?.automation?.boardId ?? "default") !== existing.boardId
        ) {
          throw new Error("result review card scope changed");
        }
        return { card, inserted: false };
      }
      if (!this.matchesUpdatedAt(key, expectedUpdatedAt)) {
        return false;
      }
      const current = this.lookup(key)?.card;
      if (
        !current ||
        current.metadata?.archivedAt ||
        (current.execution?.sessionKey ?? current.sessionKey) !== request.sessionKey ||
        (current.execution?.runId ?? current.runId) !== request.runId ||
        (current.metadata?.automation?.tenant ?? "") !== request.tenant ||
        (current.metadata?.automation?.boardId ?? "default") !== request.boardId
      ) {
        throw new Error("result review card scope changed");
      }
      assertWorkboardStatusHolds(
        current,
        value.card,
        value.card.updatedAt,
        this.listCardStatuses(cardParentIds(value.card)),
      );
      this.saveResultReview(request);
      insertCard(this.db, value.card);
      const accepted = this.lookup(key)?.card;
      if (!accepted) {
        throw new Error("result review card readback failed");
      }
      return { card: accepted, inserted: true };
    });
  }

  resolveResultReview(
    id: string,
    expectedRevision: number,
    expectedUpdatedAt: number,
    decision: "reviewed" | "withdrawn",
    now: number,
  ): { request: WorkboardResultReviewRequest; card: WorkboardCard } | undefined {
    if (decision !== "reviewed" && decision !== "withdrawn") {
      throw new Error("invalid result review decision");
    }
    const db = this.db;
    if (!("location" in db)) {
      throw new Error("Result review persistence requires SQLite.");
    }
    return runSqliteImmediateTransactionSync(db, () => {
      const row = this.getResultReviewRow(id);
      if (!row) {
        return undefined;
      }
      const request = readResultReviewRecord(parseJson(requiredString(row, "request_json")));
      const current = this.lookup(request.cardId)?.card;
      if (
        !current ||
        current.metadata?.archivedAt ||
        (current.metadata?.automation?.tenant ?? "") !== request.tenant ||
        (current.metadata?.automation?.boardId ?? "default") !== request.boardId
      ) {
        return undefined;
      }
      if (request.status !== "pending") {
        return request.status === decision &&
          request.revision === expectedRevision + 1 &&
          numberValue(row, "resolution_expected_updated_at") === expectedUpdatedAt
          ? { request, card: current }
          : undefined;
      }
      if (
        request.revision !== expectedRevision ||
        current.updatedAt !== expectedUpdatedAt ||
        (decision === "reviewed" &&
          (current.status !== "review" ||
            (current.execution?.sessionKey ?? current.sessionKey) !== request.sessionKey ||
            (current.execution?.runId ?? current.runId) !== request.runId))
      ) {
        return undefined;
      }
      const updatedAt = Math.max(now, current.updatedAt + 1);
      const card: WorkboardCard = {
        ...current,
        updatedAt,
        ...(decision === "reviewed"
          ? {
              status: "done",
              completedAt: updatedAt,
              events: [
                ...(current.events ?? []),
                {
                  id: randomUUID(),
                  kind: "moved" as const,
                  at: updatedAt,
                  fromStatus: current.status,
                  toStatus: "done" as const,
                  sessionKey: request.sessionKey,
                  runId: request.runId,
                },
              ].slice(-MAX_CARD_EVENTS),
              ...(current.execution
                ? { execution: { ...current.execution, status: "done", updatedAt } }
                : {}),
            }
          : {}),
      };
      if (decision === "reviewed") {
        assertWorkboardStatusHolds(
          current,
          card,
          updatedAt,
          this.listCardStatuses(cardParentIds(card)),
        );
      }
      const resolved: WorkboardResultReviewRequest = {
        ...request,
        status: decision,
        revision: request.revision + 1,
        resolvedAt: updatedAt,
      };
      ensureWorkboardResultReviewSchema(db);
      this.saveResultReview(resolved, expectedUpdatedAt);
      insertCard(this.db, card);
      return { request: resolved, card };
    });
  }

  register(_key: string, value: PersistedWorkboardCard): void {
    runSqliteImmediateTransactionSync(this.db, () => this.replaceCard(value.card));
  }

  registerIfAbsent(key: string, value: PersistedWorkboardCard): boolean {
    return runSqliteImmediateTransactionSync(this.db, () => {
      const inserted = insertCard(this.db, value.card, { mode: "absent", key });
      if (inserted && (value.card.status === "done" || value.card.metadata?.archivedAt)) {
        this.withdrawResultReviews(value.card.id, value.card.updatedAt);
      }
      return inserted;
    });
  }

  // The source lock and the destination write transaction cover both sides
  // of every link, the child, and its immutable replay receipt.
  private linkSourceParents(initial: WorkboardCard, parents: WorkboardSourceCardInput["parents"]) {
    let child = initial;
    const current = new Map<string, WorkboardCard>();
    for (const { id, updatedAt } of parents) {
      const parent = this.lookup(id)?.card;
      if (!parent) {
        throw new Error(`card not found: ${id}`);
      }
      // The caller admitted the claim at this revision. Do not forward claim tokens.
      if (parent.updatedAt !== updatedAt) {
        throw new Error("Parent changed during source admission; retry creation.");
      }
      current.set(id, parent);
    }
    const done = [...current.values()].every((parent) => parent.status === "done");
    if (!done && (child.status === "done" || child.status === "blocked")) {
      throw new Error("terminal child cards cannot gain incomplete parent dependencies.");
    }
    if (isActiveDependencyTarget(child, { allowStatusOnly: true })) {
      throw new Error("active child cards cannot gain parent dependencies.");
    }
    if (
      dependsOnCard([...current.keys()], child.id, (id) => current.get(id) ?? this.lookup(id)?.card)
    ) {
      throw new Error("dependency link would create a cycle.");
    }
    const now = Date.now();
    for (const parent of current.values()) {
      const links = dependencyLinks(parent, child.id, "child", child.createdAt);
      this.replaceCard(withSourceLinks(parent, links, now));
      child = withSourceLinks(
        child,
        dependencyLinks(child, parent.id, "parent", child.createdAt),
        now,
      );
    }
    const status = dependencyTargetStatus(child, now, done);
    if (status !== child.status) {
      const next = { ...child, status, updatedAt: child.updatedAt + 1 };
      next.events = appendEvent(next, updateEvent(child, next), next.updatedAt);
      return next;
    }
    return child;
  }

  publishSourceCard({
    value: { card: candidate },
    intent,
    parents,
  }: WorkboardSourceCardInput): WorkboardSourceCardResult {
    if (!("location" in this.db)) {
      throw new Error("Workboard source publication requires SQLite.");
    }
    const db = this.db;
    let card = candidate;
    return runSqliteImmediateTransactionSync(db, () => {
      const automation = card.metadata?.automation;
      const idempotencyKey = automation?.idempotencyKey;
      const tenant = automation?.tenant ?? "";
      const boardId = automation?.boardId ?? "default";
      if (idempotencyKey) {
        if (!intent) {
          throw new Error("idempotent create requires immutable intent.");
        }
        // Ordinary stores keep the portable catalog. Source-enabled stores retain
        // immutable receipts for source-bound creation.
        ensureWorkboardSourceSchema(db);
        const matches = db
          .prepare(`
          SELECT * FROM workboard_cards
          WHERE (creation_idempotency_key = ? AND creation_tenant = ? AND creation_board_id = ?)
             OR (creation_idempotency_key IS NULL AND board_id = ?
                 AND json_extract(automation_json, '$.idempotencyKey') = ?
                 AND coalesce(json_extract(automation_json, '$.tenant'), '') = ?)
          LIMIT 2
        `)
          .all(idempotencyKey, tenant, boardId, boardId, idempotencyKey, tenant);
        if (matches.length > 1) {
          throw new Error("idempotent create refused: legacy duplicate scope requires repair.");
        }
        const existing = matches[0];
        if (existing) {
          if (existing.creation_intent_json !== intent) {
            throw new Error(
              existing.creation_intent_json === null
                ? "idempotent create refused: legacy original intent is unproven."
                : "idempotent create refused: immutable intent changed.",
            );
          }
          return { card: readCard(this.db, existing), inserted: false };
        }
      }
      const exists = this.db.prepare("SELECT 1 FROM workboard_cards WHERE id = ?");
      if (exists.get(card.id)) {
        throw new Error("idempotent create refused: card identity is already occupied.");
      }
      if (parents.length) {
        card = this.linkSourceParents(card, parents);
      }
      insertCard(db, card);
      if (idempotencyKey) {
        this.db
          .prepare(`
          UPDATE workboard_cards SET creation_idempotency_key = ?, creation_tenant = ?,
            creation_board_id = ?, creation_intent_json = ?
          WHERE id = ?
        `)
          .run(idempotencyKey, tenant, boardId, intent ?? null, card.id);
      }
      return { card, inserted: true };
    });
  }

  registerIfUpdatedAt(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
  ): boolean {
    return runSqliteImmediateTransactionSync(this.db, () => {
      const updated = insertCard(this.db, value.card, {
        mode: "updated",
        key,
        updatedAt: expectedUpdatedAt,
      });
      if (updated && (value.card.status === "done" || value.card.metadata?.archivedAt)) {
        this.withdrawResultReviews(value.card.id, value.card.updatedAt);
      }
      return updated;
    });
  }

  claimIfOwnerAvailable(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
    { ownerId, now, limit }: WorkboardOwnerSlot,
  ): WorkboardOwnerClaimResult {
    return runSqliteImmediateTransactionSync(this.db, () => {
      const query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db);
      const current = executeSqliteQueryTakeFirstSync(
        this.db,
        query
          .selectFrom("workboard_cards")
          .selectAll()
          .where("id", "=", key)
          .where("updated_at", "=", expectedUpdatedAt),
      );
      if (!current) {
        return "conflict";
      }
      const candidates = query
        .selectFrom("workboard_cards")
        .select(["status", "agent_id", "claim_json", "execution_id", "execution_status"])
        .where("id", "!=", key)
        .where((eb) => eb.or([eb("archived_at", "is", null), eb("archived_at", "=", 0)]))
        .where((eb) =>
          eb.or([
            eb("status", "=", "running"),
            eb.and([eb("execution_id", "!=", ""), eb("execution_status", "=", "running")]),
            eb.and([eb("claim_json", "is not", null), eb("status", "!=", "done")]),
          ]),
        );
      let ownerActive = 0;
      for (const row of iterateSqliteQuerySync(this.db, candidates)) {
        const card = {
          // SAFETY: insertCard persists WorkboardCard.status; this keeps readCard's required-string boundary.
          status: requiredString(row, "status") as WorkboardCard["status"],
          agentId: stringValue(row, "agent_id"),
          // SAFETY: insertCard serializes WorkboardMetadata.claim; this keeps readMetadata's optional JSON boundary.
          metadata: { claim: parseJson(row.claim_json) as WorkboardMetadata["claim"] },
          execution: stringValue(row, "execution_id")
            ? {
                // SAFETY: insertCard persists WorkboardExecution.status; this keeps readExecution's required-string boundary.
                status: requiredString(row, "execution_status") as WorkboardExecution["status"],
              }
            : undefined,
        };
        if (
          workboardCardConsumesOwnerSlot(card, now) &&
          workboardCardSlotOwner(card) === ownerId &&
          ++ownerActive >= limit
        ) {
          return "owner_busy";
        }
      }
      this.replaceCard(value.card);
      return "updated";
    });
  }

  deleteIfUpdatedAt(key: string, expectedUpdatedAt: number): boolean {
    return runSqliteImmediateTransactionSync(this.db, () => {
      if (!this.matchesUpdatedAt(key, expectedUpdatedAt)) {
        return false;
      }
      this.deleteCard(key);
      return true;
    });
  }

  lookup(key: string): PersistedWorkboardCard | undefined {
    const row = this.db.prepare("SELECT * FROM workboard_cards WHERE id = ?").get(key);
    return row ? { version: 1, card: readCard(this.db, row) } : undefined;
  }

  delete(key: string): boolean {
    const result = runSqliteImmediateTransactionSync(this.db, () => this.deleteCard(key));
    return result.changes > 0;
  }

  private deleteCard(key: string) {
    this.withdrawResultReviews(key, Date.now());
    this.db
      .prepare(
        `
          DELETE FROM workboard_attachment_blobs
          WHERE attachment_id IN (
            SELECT id FROM workboard_card_attachments WHERE card_id = ?
          )
        `,
      )
      .run(key);
    return this.db.prepare("DELETE FROM workboard_cards WHERE id = ?").run(key);
  }

  private workerContextCardIds(
    scope: Extract<WorkboardCardReadScope, { kind: "worker-context" }>,
  ): string[] {
    const query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db);
    const doneParents = new Set(
      scope.parentIds.length === 0
        ? []
        : Array.from(
            iterateSqliteQuerySync(
              this.db,
              query
                .selectFrom("workboard_cards")
                .select("id")
                .where("id", "in", sqliteStringSet(scope.parentIds))
                .where("status", "=", "done"),
            ),
            (row) => requiredString(row, "id"),
          ),
    );
    const parents = scope.parentIds
      .filter((id) => doneParents.has(id))
      .slice(-MAX_WORKER_CONTEXT_PARENTS);
    const recent = scope.agentId
      ? Array.from(
          iterateSqliteQuerySync(
            this.db,
            query
              .selectFrom("workboard_cards")
              .select("id")
              .where("board_id", "=", scope.boardId)
              .where("agent_id", "=", scope.agentId)
              .where("status", "=", "done")
              .where("id", "!=", scope.cardId)
              .orderBy("updated_at", "desc")
              .orderBy("position", "asc")
              .orderBy("created_at", "asc")
              .orderBy("id", "asc")
              .limit(MAX_WORKER_CONTEXT_RECENT_CARDS),
          ),
          (row) => requiredString(row, "id"),
        )
      : [];
    return [...new Set([...parents, ...recent])];
  }

  entries(scope?: WorkboardCardReadScope): Array<{ key: string; value: PersistedWorkboardCard }> {
    return scope?.kind === "worker-context" ||
      scope?.kind === "session-links" ||
      (scope?.kind === "page" && scope.sessionKey !== undefined)
      ? runEngineStoreReadSnapshot(this.db, () => this.readEntries(scope))
      : this.readEntries(scope);
  }

  private readEntries(
    scope?: WorkboardCardReadScope,
  ): Array<{ key: string; value: PersistedWorkboardCard }> {
    let query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
      .selectFrom("workboard_cards")
      .selectAll()
      .orderBy("created_at", "asc")
      .orderBy("id", "asc");
    if (scope?.kind === "page") {
      if (scope.boardId !== undefined) {
        query = query.where("board_id", "=", scope.boardId);
      }
      if (scope.sessionKey !== undefined) {
        const ids = readSessionLinkedCardIds(this.db, {
          kind: "session-links",
          sessionKey: scope.sessionKey,
          boardId: scope.boardId,
        });
        if (ids.length === 0) {
          return [];
        }
        query = query.where("id", "in", sqliteStringSet(ids));
      }
      const after = scope.after;
      if (after) {
        query = query.where((eb) =>
          eb.or([
            eb("position", ">", after.position),
            eb.and([eb("position", "=", after.position), eb("created_at", ">", after.createdAt)]),
            eb.and([
              eb("position", "=", after.position),
              eb("created_at", "=", after.createdAt),
              eb("id", ">", after.id),
            ]),
          ]),
        );
      }
      query = query
        .clearOrderBy()
        .orderBy("position", "asc")
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .limit(scope.limit);
    } else if (scope?.kind === "board") {
      query = query.where("board_id", "=", scope.boardId);
    } else if (scope?.kind === "session") {
      query = query.where((eb) =>
        eb.or([
          eb("session_key", "=", scope.sessionKey),
          eb.and([
            eb.or([eb("session_key", "is", null), eb("session_key", "=", "")]),
            eb("execution_id", "!=", ""),
            eb("execution_session_key", "=", scope.sessionKey),
          ]),
        ]),
      );
    } else if (scope?.kind === "session-links") {
      const ids = readSessionLinkedCardIds(this.db, scope);
      if (ids.length === 0) {
        return [];
      }
      query = query.where("id", "in", sqliteStringSet(ids));
    } else if (scope?.kind === "worker-context") {
      const ids = this.workerContextCardIds(scope);
      if (ids.length === 0) {
        return [];
      }
      query = query.where("id", "in", sqliteStringSet(ids));
    }
    const rows = Array.from(iterateSqliteQuerySync(this.db, query));
    if (scope !== undefined && rows.length === 0) {
      return [];
    }
    const preloaded = loadCardChildRows(
      this.db,
      scope === undefined ? undefined : rows.map((row) => requiredString(row, "id")),
    );
    return rows.map((row) => ({
      key: requiredString(row, "id"),
      value: { version: 1, card: readCard(this.db, row, preloaded) },
    }));
  }

  findCardIdsByPrefix(prefix: string): string[] {
    return findCardIdsByPrefix(this.db, prefix);
  }

  listCardStatuses(ids: readonly string[]): Array<{ id: string; status: string }> {
    if (ids.length === 0) {
      return [];
    }
    const query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
      .selectFrom("workboard_cards")
      .select(["id", "status"])
      .where("id", "in", sqliteStringSet(ids));
    return Array.from(iterateSqliteQuerySync(this.db, query), (row) => ({
      id: requiredString(row, "id"),
      status: requiredString(row, "status"),
    }));
  }

  listBoardAggregates() {
    const rows = this.db
      .prepare(
        `
          SELECT
            board_id,
            status,
            COUNT(*) AS total,
            SUM(CASE WHEN archived_at IS NOT NULL AND archived_at <> 0 THEN 1 ELSE 0 END) AS archived,
            MAX(updated_at) AS updated_at
          FROM workboard_cards
          GROUP BY board_id, status
          ORDER BY board_id ASC, status ASC
        `,
      )
      .all();
    return rows.map((row) => ({
      boardId: requiredString(row, "board_id"),
      // SAFETY: insertCard persists the WorkboardCard status unchanged.
      status: requiredString(row, "status") as WorkboardCard["status"],
      total: requiredNumber(row, "total"),
      archived: requiredNumber(row, "archived"),
      updatedAt: requiredNumber(row, "updated_at"),
    }));
  }

  listStatsAggregates(boardId?: string): WorkboardCardStatsAggregate[] {
    let query = getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
      .selectFrom("workboard_cards")
      .select((eb) => [
        "status",
        "agent_id",
        eb.fn.countAll<number>().as("total"),
        eb.fn
          .sum<number>(
            eb
              .case()
              .when(eb.and([eb("archived_at", "is not", null), eb("archived_at", "!=", 0)]))
              .then(1)
              .else(0)
              .end(),
          )
          .as("archived"),
        eb.fn.max<number>("updated_at").as("updated_at"),
        eb.fn
          .min<number>(
            eb
              .case()
              .when(
                eb.and([
                  eb("status", "=", "ready"),
                  eb.or([eb("archived_at", "is", null), eb("archived_at", "=", 0)]),
                ]),
              )
              .then(eb.ref("updated_at"))
              .else(null)
              .end(),
          )
          .as("oldest_ready_at"),
      ])
      .groupBy(["status", "agent_id"]);
    if (boardId !== undefined) {
      query = query.where("board_id", "=", boardId);
    }
    return Array.from(iterateSqliteQuerySync(this.db, query), (row) => ({
      // SAFETY: insertCard persists the normalized WorkboardCard status unchanged.
      status: requiredString(row, "status") as WorkboardCard["status"],
      agentId: stringValue(row, "agent_id"),
      total: requiredNumber(row, "total"),
      archived: requiredNumber(row, "archived"),
      updatedAt: requiredNumber(row, "updated_at"),
      oldestReadyAt: numberValue(row, "oldest_ready_at"),
    }));
  }

  hasCards(boardId: string): boolean {
    return (
      executeSqliteQueryTakeFirstSync(
        this.db,
        getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
          .selectFrom("workboard_cards")
          .select("id")
          .where("board_id", "=", boardId)
          .limit(1),
      ) !== undefined
    );
  }
}

function readBoard(row: Row): PersistedWorkboardBoard {
  const kind = stringValue(row, "kind");
  if (kind !== undefined && kind !== "cards" && kind !== "sessions") {
    throw new Error("invalid workboard board kind");
  }
  // SAFETY: Board registration serializes defaultWorkspace unchanged.
  const defaultWorkspace = parseJson(row.default_workspace_json) as
    | PersistedWorkboardBoard["board"]["defaultWorkspace"]
    | undefined;
  // SAFETY: Board registration serializes orchestration unchanged.
  const orchestration = parseJson(row.orchestration_json) as
    | PersistedWorkboardBoard["board"]["orchestration"]
    | undefined;
  return {
    version: 1,
    board: definedFields({
      id: requiredString(row, "id"),
      ...(kind ? { kind } : {}),
      ...(kind === "sessions"
        ? { sessions: normalizeWorkboardSessionsBoardSpec(parseJson(row.sessions_spec)) }
        : {}),
      name: stringValue(row, "name"),
      description: stringValue(row, "description"),
      icon: stringValue(row, "icon"),
      color: stringValue(row, "color"),
      automationJobId: stringValue(row, "automation_job_id"),
      ...(defaultWorkspace ? { defaultWorkspace } : {}),
      ...(orchestration ? { orchestration } : {}),
      createdAt: requiredNumber(row, "created_at"),
      updatedAt: requiredNumber(row, "updated_at"),
      archivedAt: numberValue(row, "archived_at"),
    }),
  };
}

class WorkboardSqliteBoardStore implements SyncStore<WorkboardKeyedStore<PersistedWorkboardBoard>> {
  private readonly rowsQuery;

  constructor(private readonly db: WorkboardSqlConnection) {
    this.rowsQuery = getNodeSqliteKysely<{ workboard_boards: Row }>(db)
      .selectFrom("workboard_boards")
      .selectAll();
  }

  register(key: string, value: PersistedWorkboardBoard): void {
    const board = value.board;
    const write = prepareWorkboardUpsert(
      this.db,
      "workboard_boards",
      {
        id: () => board.id,
        name: () => bindNull(board.name),
        description: () => bindNull(board.description),
        icon: () => bindNull(board.icon),
        color: () => bindNull(board.color),
        kind: () => bindNull(board.kind),
        sessions_spec: () =>
          board.kind === "sessions"
            ? jsonValue(normalizeWorkboardSessionsBoardSpec(board.sessions))
            : null,
        automation_job_id: () => bindNull(board.automationJobId),
        default_workspace_json: () => jsonValue(board.defaultWorkspace),
        orchestration_json: () => jsonValue(board.orchestration),
        created_at: () => board.createdAt,
        updated_at: () => board.updatedAt,
        archived_at: () => bindNull(board.archivedAt),
      },
      ["kind", "sessions_spec"],
    );
    runSqliteImmediateTransactionSync(this.db, () => {
      const existing = this.lookup(key)?.board;
      if (existing && (existing.kind ?? "cards") !== (board.kind ?? "cards")) {
        throw new Error("board kind cannot be changed after creation.");
      }
      if (board.kind === "sessions" && !existing) {
        const card = executeSqliteQueryTakeFirstSync(
          this.db,
          getNodeSqliteKysely<WorkboardCardDatabase>(this.db)
            .selectFrom("workboard_cards")
            .select("id")
            .where("board_id", "=", key)
            .limit(1),
        );
        if (key === "default" || card) {
          throw new Error("board kind cannot be changed after creation.");
        }
      }
      write();
    });
  }

  lookup(key: string): PersistedWorkboardBoard | undefined {
    const row = executeSqliteQueryTakeFirstSync(this.db, this.rowsQuery.where("id", "=", key));
    return row ? readBoard(row) : undefined;
  }

  delete(key: string): boolean {
    const result = executeSqliteQuerySync(
      this.db,
      getNodeSqliteKysely<{ workboard_boards: Row }>(this.db)
        .deleteFrom("workboard_boards")
        .where("id", "=", key),
    );
    return (result.numAffectedRows ?? 0n) > 0n;
  }

  entries(): Array<{ key: string; value: PersistedWorkboardBoard }> {
    return keyedEntries(
      iterateSqliteQuerySync(this.db, this.rowsQuery.orderBy("id", "asc")),
      readBoard,
    );
  }
}

function readSubscription(row: Row): PersistedWorkboardNotificationSubscription {
  // SAFETY: Subscription registration serializes eventKinds unchanged.
  const eventKinds = parseJson(row.event_kinds_json) as
    | PersistedWorkboardNotificationSubscription["subscription"]["eventKinds"]
    | undefined;
  // SAFETY: Subscription registration serializes deliveredEventIds unchanged.
  const deliveredEventIds = parseJson(row.delivered_event_ids_json) as
    | PersistedWorkboardNotificationSubscription["subscription"]["deliveredEventIds"]
    | undefined;
  return {
    version: 1,
    subscription: definedFields({
      id: requiredString(row, "id"),
      boardId: requiredString(row, "board_id"),
      cardId: stringValue(row, "card_id"),
      sessionKey: stringValue(row, "session_key"),
      runId: stringValue(row, "run_id"),
      target: stringValue(row, "target"),
      ...(eventKinds ? { eventKinds } : {}),
      lastEventAt: numberValue(row, "last_event_at"),
      lastEventId: stringValue(row, "last_event_id"),
      lastEventSequence: numberValue(row, "last_event_sequence"),
      ...(deliveredEventIds ? { deliveredEventIds } : {}),
      createdAt: requiredNumber(row, "created_at"),
      updatedAt: requiredNumber(row, "updated_at"),
    }),
  };
}

class WorkboardSqliteSubscriptionStore implements SyncStore<WorkboardSubscriptionStore> {
  private readonly rowsQuery;

  constructor(private readonly db: WorkboardSqlConnection) {
    this.rowsQuery = getNodeSqliteKysely<{ workboard_notification_subscriptions: Row }>(db)
      .selectFrom("workboard_notification_subscriptions")
      .selectAll();
  }

  register(_key: string, value: PersistedWorkboardNotificationSubscription): void {
    const subscription = value.subscription;
    prepareWorkboardUpsert(this.db, "workboard_notification_subscriptions", {
      id: () => subscription.id,
      board_id: () => subscription.boardId,
      card_id: () => bindNull(subscription.cardId),
      session_key: () => bindNull(subscription.sessionKey),
      run_id: () => bindNull(subscription.runId),
      target: () => bindNull(subscription.target),
      event_kinds_json: () => jsonValue(subscription.eventKinds),
      last_event_at: () => bindNull(subscription.lastEventAt),
      last_event_id: () => bindNull(subscription.lastEventId),
      last_event_sequence: () => bindNull(subscription.lastEventSequence),
      delivered_event_ids_json: () => jsonValue(subscription.deliveredEventIds),
      created_at: () => subscription.createdAt,
      updated_at: () => subscription.updatedAt,
    })();
  }

  lookup(key: string): PersistedWorkboardNotificationSubscription | undefined {
    const row = executeSqliteQueryTakeFirstSync(this.db, this.rowsQuery.where("id", "=", key));
    return row ? readSubscription(row) : undefined;
  }

  delete(key: string): boolean {
    const result = this.db
      .prepare("DELETE FROM workboard_notification_subscriptions WHERE id = ?")
      .run(key);
    return result.changes > 0;
  }

  entries(
    options: Parameters<WorkboardSubscriptionStore["entries"]>[0] = {},
  ): Array<{ key: string; value: PersistedWorkboardNotificationSubscription }> {
    let query = this.rowsQuery;
    if (options.boardId) {
      query = query.where("board_id", "=", options.boardId);
    }
    if (options.cardId) {
      query = query.where("card_id", "=", options.cardId);
    }
    return keyedEntries(
      iterateSqliteQuerySync(this.db, query.orderBy("created_at", "asc").orderBy("id", "asc")),
      readSubscription,
    );
  }
}

function readPersistedAttachment(row: Row): PersistedWorkboardAttachment {
  return {
    version: 1,
    attachment: readAttachment(row),
    contentBase64: blobToBase64(row.content),
  };
}

class WorkboardSqliteAttachmentStore implements SyncStore<
  WorkboardKeyedStore<PersistedWorkboardAttachment>
> {
  private readonly rowsQuery;

  constructor(private readonly db: WorkboardSqlConnection) {
    this.rowsQuery = getNodeSqliteKysely<{
      workboard_card_attachments: Row;
      workboard_attachment_blobs: Row;
    }>(db)
      .selectFrom("workboard_card_attachments as a")
      .innerJoin("workboard_attachment_blobs as b", "b.attachment_id", "a.id")
      .selectAll("a")
      .select("b.content");
  }

  register(_key: string, value: PersistedWorkboardAttachment): void {
    const attachment = value.attachment;
    this.db
      .prepare(
        `
          INSERT INTO workboard_attachment_blobs (attachment_id, content)
          VALUES (?, ?)
          ON CONFLICT(attachment_id) DO UPDATE SET content = excluded.content
        `,
      )
      .run(attachment.id, Buffer.from(value.contentBase64, "base64"));
  }

  lookup(key: string): PersistedWorkboardAttachment | undefined {
    const row = executeSqliteQueryTakeFirstSync(this.db, this.rowsQuery.where("a.id", "=", key));
    return row ? readPersistedAttachment(row) : undefined;
  }

  delete(key: string): boolean {
    const deleted = runSqliteImmediateTransactionSync(this.db, () => {
      this.db.prepare("DELETE FROM workboard_attachment_blobs WHERE attachment_id = ?").run(key);
      return this.db.prepare("DELETE FROM workboard_card_attachments WHERE id = ?").run(key);
    });
    return deleted.changes > 0;
  }

  entries(): Array<{ key: string; value: PersistedWorkboardAttachment }> {
    return keyedEntries(
      iterateSqliteQuerySync(
        this.db,
        this.rowsQuery.orderBy("a.created_at", "asc").orderBy("a.id", "asc"),
      ),
      readPersistedAttachment,
    );
  }
}

export function createWorkboardSqliteKernel(
  dbPath: string,
  retainClose?: (close: () => void) => void,
  postgresInput?: DatabaseEngineInput,
): WorkboardSqliteKernel {
  const { db, close } = createWorkboardDatabase(dbPath, retainClose, postgresInput);
  const boards = new WorkboardSqliteBoardStore(db);
  const cards = new WorkboardSqliteCardStore(db);
  return {
    cards,
    resultReviews: {
      get: cards.getResultReview.bind(cards),
      list: cards.listResultReviews.bind(cards),
      register: cards.registerWithResultReview.bind(cards),
      resolve: cards.resolveResultReview.bind(cards),
    },
    registerSource: cards.publishSourceCard.bind(cards),
    boards,
    sessionsBoard: new WorkboardSqliteSessionsBoardStore(db, boards),
    subscriptions: new WorkboardSqliteSubscriptionStore(db),
    attachments: new WorkboardSqliteAttachmentStore(db),
    assertSettled() {
      assertTransactionUsable(db);
      if (!db.isOpen) {
        throw new Error("Workboard database is closed");
      }
      if (db.isTransaction) {
        throw new Error("Workboard database left an unsettled transaction");
      }
    },
    close,
    withWriteTransaction: (operation, options) =>
      runSqliteImmediateTransactionSync(db, operation, options),
  };
}
