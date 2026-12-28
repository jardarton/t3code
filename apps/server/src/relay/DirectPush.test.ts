import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MilestoneId, type MilestoneEvent } from "@t3tools/contracts/milestones";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import { makeRegistry } from "./DirectPush.ts";

it.effect("delivers thread links only for current, authorized devices and drops stale tokens", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const registry = yield* makeRegistry("sandbox:org.example.fork");
    const environment = EnvironmentId.make("home");
    const event = {
      type: "thread.run_settled",
      id: MilestoneId.make("done"),
      occurredAt: "2026-01-01T00:00:00.000Z",
      projectId: null,
      threadId: ThreadId.make("thread"),
      parentThreadId: null,
      actor: { type: "system" },
      isSubagentChild: false,
      runId: RunId.make("run"),
      outcome: "completed",
    } satisfies MilestoneEvent;
    const delivered: string[] = [];
    const send = (token: string, payload: string) =>
      Effect.sync(() => {
        delivered.push(token);
        assert.deepStrictEqual(JSON.parse(payload).body, {
          environmentId: "home",
          threadId: "thread",
          deepLink: "/threads/home/thread",
        });
        return 410;
      });
    for (const name of ["active", "expired", "revoked", "restricted"]) {
      const session = AuthSessionId.make(name);
      yield* sql`INSERT INTO auth_sessions (session_id,subject,scopes,method,issued_at,expires_at,revoked_at)
        VALUES (${session},'phone',${name === "restricted" ? "[]" : '["orchestration:read"]'},'pairing','2020-01-01T00:00:00.000Z',
        ${name === "expired" ? "2021-01-01T00:00:00.000Z" : "2099-01-01T00:00:00.000Z"},${name === "revoked" ? "2021-01-01T00:00:00.000Z" : null})`;
      yield* registry.register(session, { token: name, onlyWhenNeeded: false });
    }
    const active = AuthSessionId.make("active");
    yield* registry.register(active, { token: "updated", onlyWhenNeeded: true });
    yield* registry.deliver(event, environment, send);
    assert.deepStrictEqual(delivered, []);
    const failure = { ...event, outcome: "failed" } as const;
    yield* registry.deliver(failure, environment, send);
    yield* registry.deliver(failure, environment, send);
    yield* registry.register(active, { token: "new", onlyWhenNeeded: false });
    yield* registry.register(active, { token: null, onlyWhenNeeded: false });
    yield* registry.deliver(event, environment, send);
    assert.deepStrictEqual(delivered, ["updated"]);
  }).pipe(Effect.provide(Sqlite.layerMemory.pipe(Layer.provide(NodeServices.layer)))),
);
