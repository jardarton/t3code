import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { LiveActivityState, LiveActivitySync } from "@t3tools/contracts/server";
import {
  projectThreadAwarenessV2,
  subagentUserWait,
  type AgentAwarenessPhase,
  type SubagentRequestAwareness,
} from "@t3tools/shared/agentAwareness";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import { DirectPush } from "./DirectPush.ts";

// iOS may hold updates for a locked phone, so upstream's 10 minutes reads "Out of date" too often.
const STALE_SECONDS = 60 * 60;
const HEARTBEAT = "10 minutes";
const DISMISS_SECONDS = 5 * 60;
const FINISHED_FOR_MS = 15 * 60 * 1000;
// The app starts the card as it sends the message, before the run exists here.
const START_GRACE_MS = 20_000;
const MAX_ROWS = 5;
const MAX_PAYLOAD_BYTES = 4096;

const STATUS: Record<AgentAwarenessPhase, string> = {
  waiting_for_approval: "Approval",
  waiting_for_input: "Input",
  failed: "Failed",
  starting: "Connecting",
  running: "Working",
  completed: "Done",
  stale: "Waiting",
};
const PRIORITY = Object.keys(STATUS);
const isFinished = (phase: string) => phase === "completed" || phase === "failed";
const isWaiting = (phase: string) => phase.startsWith("waiting_for");
const short = (text: string) => {
  const chars = Array.from(text.trim());
  return chars.length > 60 ? `${chars.slice(0, 59).join("")}…` : chars.join("");
};

/** What the card shows; null once nothing is working or recently finished. */
export function liveActivityState(input: {
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<AgentAwarenessThread>;
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly nowMs: number;
}): LiveActivityState | null {
  const childWaits = new Map<string, SubagentRequestAwareness>();
  for (const thread of input.threads) {
    if (thread.lineage.relationshipToParent !== "subagent") continue;
    const wait = subagentUserWait(thread);
    if (wait === null) continue;
    childWaits.set(thread.lineage.rootThreadId, {
      requestId: wait.id,
      waitsForInput: wait.waitsForInput,
      updatedAt: thread.updatedAt,
    });
  }
  const rows = input.threads.flatMap((thread) => {
    const state = projectThreadAwarenessV2({
      environmentId: input.environmentId,
      project: { title: input.projectTitles.get(thread.projectId) ?? "" },
      thread,
      pendingSubagentRequest: childWaits.get(thread.id) ?? null,
    });
    if (state === null || thread.archivedAt !== null) return [];
    if (isFinished(state.phase) && input.nowMs - Date.parse(state.updatedAt) > FINISHED_FOR_MS) {
      return [];
    }
    return [
      {
        environmentId: state.environmentId,
        threadId: state.threadId,
        projectTitle: short(state.projectTitle),
        threadTitle: short(state.threadTitle),
        modelTitle: short(state.modelTitle),
        phase: state.phase,
        status: STATUS[state.phase],
        updatedAt: state.updatedAt,
        deepLink: state.deepLink,
      },
    ];
  });
  if (rows.length === 0) return null;
  const active = rows.filter((row) => !isFinished(row.phase));
  const newestFirst = rows.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const rank = (phase: AgentAwarenessPhase) =>
    PRIORITY.indexOf(phase) + (active.length > 0 && isFinished(phase) ? PRIORITY.length : 0);
  return {
    title: "Trådvesenet",
    subtitle:
      active.length > 0
        ? "Agent work in progress"
        : newestFirst[0]!.phase === "failed"
          ? "Agent work failed"
          : "Agent work completed",
    activeCount: active.length,
    updatedAt: newestFirst[0]!.updatedAt,
    activities: newestFirst.toSorted((a, b) => rank(a.phase) - rank(b.phase)).slice(0, MAX_ROWS),
  };
}

/** Drops the last rows until APNs accepts the size. */
export function liveActivityPayload(state: LiveActivityState | null, nowMs: number): string {
  const timestamp = Math.floor(nowMs / 1000);
  const active = state !== null && state.activeCount > 0;
  for (let rows = MAX_ROWS; ; rows -= 1) {
    const payload = JSON.stringify({
      aps: {
        timestamp,
        event: active ? "update" : "end",
        ...(state === null
          ? {}
          : {
              "content-state": {
                name: "AgentActivity",
                props: JSON.stringify({ ...state, activities: state.activities.slice(0, rows) }),
              },
            }),
        ...(active
          ? { "stale-date": timestamp + STALE_SECONDS }
          : { "dismissal-date": timestamp + (state === null ? 0 : DISMISS_SECONDS) }),
      },
    });
    if (rows === 0 || Buffer.byteLength(payload) <= MAX_PAYLOAD_BYTES) return payload;
  }
}

/** Ignores times, which change with every step of a running agent. */
const visible = (state: LiveActivityState | null) =>
  JSON.stringify(
    state && [state.activeCount, state.activities.map(({ updatedAt: _, ...row }) => row)],
  );

export const makeCards = Effect.fn("DirectLiveActivity.makeCards")(function* <E, E2>(input: {
  readonly topic: string;
  readonly read: Effect.Effect<LiveActivityState | null, E>;
  readonly send: (
    token: string,
    payload: string,
    priority: "5" | "10",
  ) => Effect.Effect<number, E2>;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS direct_apns_activities (
    session_id TEXT PRIMARY KEY REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
    topic TEXT NOT NULL, token TEXT NOT NULL, registered_at INTEGER NOT NULL
  )`;
  const sent = new Map<string, string>();
  const lock = yield* Semaphore.make(1);

  const sync = Effect.fn("DirectLiveActivity.sync")(function* (heartbeat: boolean) {
    const cards = yield* sql<{ session_id: string; token: string; registered_at: number }>`
      SELECT card.session_id, card.token, card.registered_at FROM direct_apns_activities card
      JOIN auth_sessions session USING (session_id)
      WHERE card.topic = ${input.topic} AND session.revoked_at IS NULL
      AND session.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND EXISTS (SELECT 1 FROM json_each(session.scopes) WHERE value = ${AuthOrchestrationReadScope})`;
    if (cards.length === 0) return;
    const state = yield* input.read;
    const now = yield* Clock.currentTimeMillis;
    const active = state !== null && state.activeCount > 0;
    const content = visible(state);
    const urgent = !active || state.activities.some((row) => isWaiting(row.phase));
    yield* Effect.forEach(
      cards,
      Effect.fnUntraced(function* (card) {
        if (!active && now - card.registered_at < START_GRACE_MS) return;
        const key = `${card.token}:${content}`;
        const changed = sent.get(card.session_id) !== key;
        if (!changed && !heartbeat) return;
        const status = yield* input
          .send(card.token, liveActivityPayload(state, now), changed && urgent ? "10" : "5")
          .pipe(Effect.orElseSucceed(() => 0));
        if (status === 200) sent.set(card.session_id, key);
        else yield* Effect.logWarning("Live Activity push failed", { status });
        if ((status === 200 && !active) || status === 400 || status === 410) {
          sent.delete(card.session_id);
          yield* sql`DELETE FROM direct_apns_activities
            WHERE session_id = ${card.session_id} AND token = ${card.token}`;
        }
      }),
      { discard: true },
    );
  }, lock.withPermit);

  const register = Effect.fn("DirectLiveActivity.register")(function* (
    sessionId: AuthSessionId,
    token: string | null,
  ) {
    if (token === null) {
      sent.delete(sessionId);
      yield* sql`DELETE FROM direct_apns_activities WHERE session_id = ${sessionId}`;
      return;
    }
    yield* sql`INSERT INTO direct_apns_activities (session_id, topic, token, registered_at)
      VALUES (${sessionId}, ${input.topic}, ${token.toLowerCase()}, ${yield* Clock.currentTimeMillis})
      ON CONFLICT(session_id) DO UPDATE SET topic = excluded.topic, token = excluded.token,
        registered_at = CASE WHEN token = excluded.token THEN registered_at ELSE excluded.registered_at END`;
  });
  return { sync, register };
});

export class DirectLiveActivity extends Context.Service<
  DirectLiveActivity,
  {
    /** Registers or drops the caller's card, and returns what a card would show now. */
    readonly sync: (
      sessionId: AuthSessionId,
      input: LiveActivitySync,
    ) => Effect.Effect<LiveActivityState | null>;
  }
>()("t3/relay/DirectLiveActivity") {}

const make = Effect.gen(function* () {
  const push = yield* DirectPush;
  const { sendActivity, topic } = push;
  if (sendActivity === undefined || topic === undefined) {
    return DirectLiveActivity.of({
      sync: Effect.fn("DirectLiveActivity.syncClient")(() => Effect.succeed(null)),
    });
  }
  const threads = yield* ThreadManagementService;
  const projects = yield* ProjectService;
  const scope = yield* Effect.scope;
  const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
  const read = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const { threads: snapshot } = yield* threads.getAgentAwarenessSnapshot(undefined, {
      completedAfter: DateTime.formatIso(DateTime.makeUnsafe(nowMs - FINISHED_FOR_MS)),
    });
    const known = yield* projects.snapshot;
    return liveActivityState({
      environmentId,
      threads: snapshot,
      projectTitles: new Map(known.projects.map((project) => [project.id, project.title])),
      nowMs,
    });
  });
  const cards = yield* makeCards({ topic, read, send: sendActivity });
  const quietly = (heartbeat: boolean) =>
    cards
      .sync(heartbeat)
      .pipe(Effect.catchCause(() => Effect.logWarning("Live Activity update failed")));
  const changes = threads.streamReactorEvents("withTurnItems").pipe(
    Stream.filter(
      ({ type }) =>
        type.startsWith("run.") ||
        type.startsWith("thread.") ||
        type === "runtime-request.updated" ||
        type === "subagent.updated" ||
        type === "turn-item.updated",
    ),
    Stream.groupedWithin(1000, "1 second"),
  );
  yield* forkParked(Stream.runForEach(changes, () => quietly(false)));
  yield* forkParked(Effect.forever(Effect.sleep(HEARTBEAT).pipe(Effect.andThen(quietly(true)))));
  return DirectLiveActivity.of({
    sync: Effect.fn("DirectLiveActivity.syncClient")(
      function* (sessionId, { token }) {
        if (token !== undefined) {
          yield* cards.register(sessionId, token);
          if (token !== null) {
            yield* quietly(false).pipe(
              Effect.andThen(Effect.sleep(START_GRACE_MS + 1000)),
              Effect.andThen(quietly(false)),
              Effect.forkIn(scope),
            );
          }
        }
        return yield* read;
      },
      Effect.catchCause(() => Effect.succeed(null)),
    ),
  });
});

export const layer = Layer.effect(DirectLiveActivity, make);
