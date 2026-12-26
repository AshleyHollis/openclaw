/** @jsxImportSource @solidjs/web */
import type { WorkboardResultReviewRequest } from "@openclaw/workboard-contract";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { t } from "../../i18n/index.ts";
import { workboardCardBoardId } from "../../lib/workboard/board-filter.ts";
import { replaceCard } from "../../lib/workboard/card-state.ts";
import { runWorkboardCardMutation } from "../../lib/workboard/mutations.ts";
import { normalizeCardPayload } from "../../lib/workboard/normalization.ts";
import type { WorkboardCard } from "../../lib/workboard/types.ts";
import { workboardMutationContext, type WorkboardProps } from "./view-helpers.tsx";

export function CardResultReview(props: {
  owner: WorkboardProps;
  card: WorkboardCard;
  writable: boolean;
  busy: boolean;
}) {
  const [request, setRequest] = createSignal<WorkboardResultReviewRequest>();
  const [unavailable, setUnavailable] = createSignal(false);
  const cardScope = (card: WorkboardCard) => ({
    cardId: card.id,
    boardId: workboardCardBoardId(card),
    tenant: card.metadata?.automation?.tenant ?? "",
  });
  const connectedClient = createMemo(() => (props.owner.connected ? props.owner.client : null));
  const activeCardId = createMemo(() => props.card.id);
  const activeBoardId = createMemo(() => workboardCardBoardId(props.card));
  const activeTenant = createMemo(() => props.card.metadata?.automation?.tenant ?? "");
  const updatedAt = createMemo(() => props.card.updatedAt);
  const eligibleStatus = createMemo(
    () => props.card.status === "review" || props.card.status === "done",
  );
  createEffect(
    () => ({
      client: connectedClient(),
      cardId: activeCardId(),
      boardId: activeBoardId(),
      tenant: activeTenant(),
      updatedAt: updatedAt(),
      eligible: eligibleStatus(),
    }),
    (current) => {
      setRequest(undefined);
      setUnavailable(false);
      if (!current.client || !current.eligible) {
        return undefined;
      }
      const { client, cardId, boardId, tenant } = current;
      let active = true;
      void client
        .request<{ requests: WorkboardResultReviewRequest[] }>("workboard.resultReviews.list", {
          cardId,
          boardId,
          tenant,
        })
        .then(
          (response) => {
            if (active) {
              const card = props.card;
              const requests = response?.requests;
              if (!Array.isArray(requests)) {
                setUnavailable(card.status === "review");
                return;
              }
              const exactRequests = requests.filter(
                (item) =>
                  item.cardId === cardId &&
                  item.boardId === boardId &&
                  item.tenant === tenant &&
                  item.sessionKey === (card.execution?.sessionKey ?? card.sessionKey) &&
                  item.runId === (card.execution?.runId ?? card.runId),
              );
              setRequest(
                exactRequests.find((item) => item.status === "pending") ?? exactRequests.at(-1),
              );
            }
          },
          () => {
            if (active && props.card.status === "review") {
              setUnavailable(true);
            }
          },
        );
      return () => {
        active = false;
      };
    },
  );
  async function resolve(decision: "reviewed" | "withdrawn") {
    const review = request();
    const card = props.card;
    if (!review || review.status !== "pending" || !props.writable || props.busy) {
      return;
    }
    await runWorkboardCardMutation(
      { ...workboardMutationContext(props.owner), cardId: card.id },
      async (state, client) => {
        const payload = await client.request<{ card: unknown }>("workboard.resultReviews.resolve", {
          ...cardScope(card),
          requestId: review.id,
          expectedUpdatedAt: card.updatedAt,
          expectedRevision: review.revision,
          decision,
        });
        replaceCard(state, normalizeCardPayload(payload));
      },
    );
  }

  return (
    <>
      <Show when={unavailable()}>
        <p role="status">{t("workboard.resultReviewUnavailable")}</p>
      </Show>
      <Show when={request()}>
        {(review) => (
          <section
            class="workboard-detail__execution"
            aria-label={t("workboard.resultReviewTitle")}
          >
            <h3>{t("workboard.resultReviewTitle")}</h3>
            <p>{review().result.summary}</p>
            <For each={review().result.proof} keyed={(proof) => proof.id}>
              {(proof) => (
                <p>{[proof().label, proof().status, proof().note].filter(Boolean).join(" · ")}</p>
              )}
            </For>
            <For each={review().result.artifacts} keyed={(artifact) => artifact.id}>
              {(artifact) => <p>{artifact().label ?? artifact().path ?? artifact().url}</p>}
            </For>
            <Show
              when={
                review().status === "pending" && props.writable && props.card.status === "review"
              }
            >
              <div class="workboard-detail__actions">
                <button
                  type="button"
                  class="btn primary"
                  disabled={props.busy}
                  onClick={() => void resolve("reviewed")}
                >
                  {t("workboard.resultReviewMark")}
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={props.busy}
                  onClick={() => void resolve("withdrawn")}
                >
                  {t("workboard.resultReviewWithdraw")}
                </button>
              </div>
            </Show>
            <Show when={review().status !== "pending"}>
              <p role="status">
                {t(
                  review().status === "reviewed"
                    ? "workboard.resultReviewReviewed"
                    : "workboard.resultReviewWithdrawn",
                )}
              </p>
            </Show>
          </section>
        )}
      </Show>
    </>
  );
}
