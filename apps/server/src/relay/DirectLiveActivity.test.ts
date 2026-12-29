import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { LiveActivityState } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../persistence/Sqlite.ts";
import { liveActivityPayload, makeCards } from "./DirectLiveActivity.ts";

const state = (phase: "running" | "completed", updatedAt: string): LiveActivityState => ({
  title: "Fork",
  subtitle: "Work",
  activeCount: phase === "running" ? 1 : 0,
  updatedAt,
  activities: Array.from({ length: 5 }, (_, index) => ({
    environmentId: "home",
    threadId: `thread-${index}`,
    projectTitle: "Project",
    threadTitle: "Thread",
    modelTitle: "model",
    phase,
    status: "Working",
    updatedAt,
    deepLink: `/threads/home/thread-${index}`,
  })),
});

it.effect("pushes a card only when it changes, keeps it fresh, and ends it once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let current: LiveActivityState | null = null;
    const events: string[] = [];
    const cards = yield* makeCards({
      topic: "sandbox:org.example.fork",
      read: Effect.sync(() => current),
      send: (token, payload, priority) =>
        Effect.sync(() => {
          events.push(`${token} ${JSON.parse(payload).aps.event} ${priority}`);
          return 200;
        }),
    });
    const session = AuthSessionId.make("phone");
    yield* sql`INSERT INTO auth_sessions (session_id,subject,scopes,method,issued_at,expires_at)
      VALUES (${session},'phone','["orchestration:read"]','pairing','2020-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z')`;
    yield* cards.register(session, "AA");
    // The run does not exist yet.
    yield* cards.sync(false);
    assert.deepStrictEqual(events, []);
    current = state("running", "2026-01-01T00:00:00.000Z");
    yield* cards.sync(false);
    current = state("running", "2026-01-01T00:00:09.000Z");
    yield* cards.sync(false);
    yield* cards.sync(true);
    yield* TestClock.adjust("1 minute");
    current = state("completed", "2026-01-01T00:01:00.000Z");
    yield* cards.sync(false);
    yield* cards.sync(true);
    assert.deepStrictEqual(events, ["aa update 5", "aa update 5", "aa end 10"]);
  }).pipe(Effect.provide(Sqlite.layerMemory.pipe(Layer.provide(NodeServices.layer)))),
);

it("keeps a card with long multibyte titles inside the APNs limit", () => {
  const long = state("running", "2026-01-01T00:00:00.000Z");
  const payload = liveActivityPayload(
    {
      ...long,
      activities: long.activities.map((row) => ({ ...row, threadTitle: "糸".repeat(300) })),
    },
    0,
  );
  assert.isAtMost(Buffer.byteLength(payload), 4096);
  assert.isAbove(JSON.parse(JSON.parse(payload).aps["content-state"].props).activities.length, 0);
});
