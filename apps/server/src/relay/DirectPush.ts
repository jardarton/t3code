import * as NodeHttp2 from "node:http2";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import type { DirectPushRegistration } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Base64Url from "effect/encoding/Base64Url";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { MilestoneHub } from "../milestones/MilestoneHub.ts";
import { forkParked } from "../serverActivation.ts";

export class DirectPush extends Context.Service<
  DirectPush,
  {
    readonly bundleId?: string;
    readonly topic?: string;
    /** Sends to a Live Activity's own token and returns the APNs status. */
    readonly sendActivity?: (
      token: string,
      payload: string,
      priority: "5" | "10",
    ) => Effect.Effect<number, unknown>;
    readonly register: (
      sessionId: AuthSessionId,
      input: DirectPushRegistration,
    ) => Effect.Effect<boolean>;
  }
>()("t3/relay/DirectPush") {}

const disabled = DirectPush.of({
  register: Effect.fn("DirectPush.register")(() => Effect.succeed(false)),
});
class ApnsError extends Schema.TaggedError<ApnsError>()("ApnsError", { cause: Schema.Defect() }) {}
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function alertBody(event: MilestoneEvent) {
  if (event.type === "thread.needs_input") {
    return event.kind === "approval" ? "Approval required" : "An agent needs your input";
  }
  if (event.type !== "thread.run_settled") return null;
  if (event.outcome === "failed") return "Agent run failed";
  return event.outcome === "completed" ? "Agent finished" : null;
}

type Send = (token: string, payload: string) => Effect.Effect<number, ApnsError>;

export const makeRegistry = Effect.fn("DirectPush.makeRegistry")(function* (topic: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS direct_apns_devices (
    session_id TEXT PRIMARY KEY REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
    topic TEXT NOT NULL, token TEXT NOT NULL, only_when_needed INTEGER NOT NULL,
    UNIQUE(topic, token)
  )`;
  const register = Effect.fn("DirectPush.register")(function* (
    sessionId: AuthSessionId,
    input: DirectPushRegistration,
  ) {
    if (input.token === null) {
      yield* sql`DELETE FROM direct_apns_devices WHERE session_id = ${sessionId}`;
    } else {
      yield* sql`INSERT OR REPLACE INTO direct_apns_devices (session_id, topic, token, only_when_needed)
        VALUES (${sessionId}, ${topic}, ${input.token.toLowerCase()}, ${Number(input.onlyWhenNeeded)})`;
    }
    return true;
  });
  const deliver = Effect.fn("DirectPush.deliver")(function* (
    event: MilestoneEvent,
    environmentId: EnvironmentId,
    send: Send,
  ) {
    const body = alertBody(event);
    if (!body || !event.threadId) return;
    const completed = event.type === "thread.run_settled" && event.outcome === "completed";
    const devices = yield* sql<{
      token: string;
    }>`SELECT device.token FROM direct_apns_devices device
      JOIN auth_sessions session USING (session_id)
      WHERE device.topic = ${topic} AND session.revoked_at IS NULL
      AND session.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND EXISTS (SELECT 1 FROM json_each(session.scopes) WHERE value = ${AuthOrchestrationReadScope})
      AND (device.only_when_needed = 0 OR ${Number(completed)} = 0)`;
    if (devices.length === 0) return;
    const [thread] = yield* sql<{ title: string | null }>`
      SELECT json_extract(payload_json, '$.title') AS title
      FROM orchestration_v2_projection_threads WHERE thread_id = ${event.threadId}`;
    const title = thread?.title?.trim().slice(0, 120) || "Trådvesenet";
    const payload = yield* encodeJson({
      aps: {
        alert: { title, body },
        sound: "default",
        "thread-id": `${environmentId}/${event.threadId}`,
      },
      body: {
        environmentId,
        threadId: event.threadId,
        deepLink: `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(event.threadId)}`,
      },
    });
    yield* Effect.forEach(
      devices,
      ({ token }) =>
        Effect.gen(function* () {
          const status = yield* send(token, payload);
          if (status === 410) {
            yield* sql`DELETE FROM direct_apns_devices WHERE topic = ${topic} AND token = ${token}`;
          } else if (status !== 200) {
            yield* Effect.logWarning("Direct APNs delivery rejected", { status });
          }
        }).pipe(Effect.catchCause(() => Effect.logWarning("Direct APNs delivery failed"))),
      { concurrency: 4, discard: true },
    );
  });
  return { register, deliver };
});

const makeSender = Effect.fn("DirectPush.makeSender")(function* (
  bundleId: string,
  sandbox: boolean,
) {
  const team = yield* Config.NonEmptyString("T3CODE_APNS_TEAM_ID");
  const keyId = yield* Config.NonEmptyString("T3CODE_APNS_KEY_ID");
  const file = yield* Config.NonEmptyString("T3CODE_APNS_KEY_FILE");
  const pem = yield* (yield* FileSystem.FileSystem).readFileString(file);
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const key = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey(
        "pkcs8",
        Buffer.from(pem.replace(/-----[^-]+-----/g, ""), "base64"),
        algorithm,
        false,
        ["sign"],
      ),
    catch: (cause) => new ApnsError({ cause }),
  });
  const host = sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
  let connection: NodeHttp2.ClientHttp2Session | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => connection?.destroy()));
  let cached: { jwt: string; until: number } | undefined;
  const authorize = yield* Semaphore.make(1);
  const authorization = authorize.withPermits(1)(
    Effect.gen(function* () {
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      if (cached && now < cached.until) return cached.jwt;
      const header = Base64Url.encode(yield* encodeJson({ alg: "ES256", kid: keyId }));
      const claims = Base64Url.encode(yield* encodeJson({ iss: team, iat: now }));
      const data = `${header}.${claims}`;
      const signature = yield* Effect.tryPromise({
        try: () => crypto.subtle.sign(algorithm, key, new TextEncoder().encode(data)),
        catch: (cause) => new ApnsError({ cause }),
      });
      const jwt = `${data}.${Base64Url.encode(new Uint8Array(signature))}`;
      cached = { jwt, until: now + 3000 };
      return jwt;
    }),
  );
  return (token: string, payload: string, activityPriority?: "5" | "10") =>
    authorization.pipe(
      Effect.flatMap((jwt) =>
        Effect.tryPromise({
          try: (signal) =>
            new Promise<number>((resolve, reject) => {
              if (!connection || connection.closed || connection.destroyed) {
                const session = NodeHttp2.connect(host);
                session.on("error", () => session.destroy());
                session.setTimeout(60_000, () => session.close());
                connection = session;
              }
              const request = connection.request(
                {
                  ":method": "POST",
                  ":path": `/3/device/${token}`,
                  authorization: `bearer ${jwt}`,
                  "apns-topic": activityPriority ? `${bundleId}.push-type.liveactivity` : bundleId,
                  "apns-push-type": activityPriority ? "liveactivity" : "alert",
                  "apns-priority": activityPriority ?? "10",
                  // A sleeping phone gets a held card update later; an old alert is noise.
                  ...(activityPriority ? {} : { "apns-expiration": "0" }),
                },
                { signal },
              );
              request.once("response", (headers) => resolve(Number(headers[":status"])));
              request.once("error", reject);
              request.once("close", () => reject(new Error("APNs stream closed")));
              request.resume();
              request.end(payload);
            }),
          catch: (cause) => new ApnsError({ cause }),
        }),
      ),
      Effect.timeout("10 seconds"),
      Effect.mapError((cause) => new ApnsError({ cause })),
    );
});

const make = Effect.gen(function* () {
  const bundleId = yield* Config.String("T3CODE_APNS_BUNDLE_ID").pipe(Config.withDefault(""));
  if (!bundleId) return disabled;
  const environment = yield* Config.schema(
    Schema.Literals(["sandbox", "production"]),
    "T3CODE_APNS_ENVIRONMENT",
  );
  const send = yield* makeSender(bundleId, environment === "sandbox");
  const topic = `${environment}:${bundleId}`;
  const registry = yield* makeRegistry(topic);
  const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
  const events = yield* (yield* MilestoneHub).subscribe({
    types: ["thread.needs_input", "thread.run_settled"],
  });
  yield* forkParked(
    events.pipe(
      Stream.runForEach((event) =>
        registry
          .deliver(event, environmentId, send)
          .pipe(Effect.catchCause(() => Effect.logWarning("Direct APNs lookup failed"))),
      ),
    ),
  );
  return DirectPush.of({
    bundleId,
    topic,
    sendActivity: send,
    register: Effect.fn("DirectPush.register")((sessionId, input) =>
      registry.register(sessionId, input).pipe(Effect.orElseSucceed(() => false)),
    ),
  });
});

export const layer = Layer.effect(
  DirectPush,
  make.pipe(
    Effect.catch(() =>
      Effect.logWarning("Direct APNs disabled: check signing configuration and database").pipe(
        Effect.as(disabled),
      ),
    ),
  ),
);
