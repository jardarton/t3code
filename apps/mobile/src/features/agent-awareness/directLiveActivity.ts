import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LiveActivityState } from "@t3tools/contracts/server";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import Constants from "expo-constants";
import type { LiveActivity } from "expo-widgets";
import { getMessages, msg } from "gt-react-native";
import { AppState } from "react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import type { AgentActivityProps } from "../../widgets/AgentActivity";
import {
  dismissEndedAgentLiveActivities,
  getAgentLiveActivities,
  startAgentLiveActivity,
} from "./agentLiveActivity";
import { directBundleId, directPush } from "./directPush";

const STALE_AFTER_MS = 60 * 60_000;
const RETRY_MS = 5_000;

/** One card per server: each updates its own, and no relay merges them. */
const cards = new Map<EnvironmentId, LiveActivity<AgentActivityProps>>();
let queue: Promise<unknown> = Promise.resolve();

const enqueue = (work: () => Promise<void>) => {
  queue = queue.then(work).catch(() => undefined);
};

/** Undefined when the server could not be asked. */
async function sync(environmentId: EnvironmentId, input: { readonly token?: string | null }) {
  const result = await runAtomCommand(appAtomRegistry, serverEnvironment.syncLiveActivity, {
    environmentId,
    input,
  });
  return result._tag === "Success" ? result.value : undefined;
}

const enabled = () => {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? preferences.value.liveActivitiesEnabled !== false
    : null;
};

function pruneCards() {
  dismissEndedAgentLiveActivities();
  const live = getAgentLiveActivities();
  const ids = new Set(live.map((activity) => activity.getId()));
  for (const [environmentId, card] of cards) {
    if (!ids.has(card.getId())) cards.delete(environmentId);
  }
  return live;
}

function startCard(environmentId: EnvironmentId, state: LiveActivityState) {
  const card = startAgentLiveActivity(state, new Date(Date.now() + STALE_AFTER_MS));
  if (!card) return;
  cards.set(environmentId, card);
  card.addPushTokenListener(({ pushToken }) => {
    if (pushToken && cards.get(environmentId) === card) {
      void sync(environmentId, { token: pushToken });
    }
  });
}

async function registerCard(environmentId: EnvironmentId) {
  const token = await cards.get(environmentId)?.getPushToken();
  return token ? sync(environmentId, { token }) : null;
}

/** A server that does not answer cannot update the card, which would only go stale. */
async function registerNewCard(environmentId: EnvironmentId) {
  const card = cards.get(environmentId);
  const answer = await registerCard(environmentId);
  if (answer === undefined && card) {
    cards.delete(environmentId);
    await card.end("immediate");
  }
  return answer;
}

async function refresh() {
  const environments = [...appAtomRegistry.get(directPush.targets).keys()];
  const on = enabled();
  if (AppState.currentState !== "active" || environments.length === 0 || on === null) return;
  const live = pruneCards();
  // After a restart nothing says which server a card belongs to, so start over.
  const known = new Set([...cards.values()].map((card) => card.getId()));
  for (const activity of live) {
    if (!on || !known.has(activity.getId())) await activity.end("immediate");
  }
  if (!on) {
    cards.clear();
    await Promise.all(environments.map((id) => sync(id, { token: null })));
    return;
  }
  const answers = await Promise.all(
    environments.map(async (environmentId) => {
      if (cards.has(environmentId)) return registerCard(environmentId);
      const state = await sync(environmentId, {});
      if (!state || state.activeCount === 0 || AppState.currentState !== "active") return state;
      startCard(environmentId, state);
      return registerNewCard(environmentId);
    }),
  );
  if (answers.includes(undefined)) setTimeout(() => enqueue(refresh), RETRY_MS);
}

/** iOS lets only an open app start a card, so sending a message starts it. */
export function armDirectLiveActivity(input: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly projectTitle: string;
}) {
  enqueue(async () => {
    if (enabled() !== true) return;
    if (!appAtomRegistry.get(directPush.targets).has(input.environmentId)) return;
    pruneCards();
    if (cards.has(input.environmentId)) return;
    const m = await getMessages();
    const updatedAt = new Date().toISOString();
    startCard(input.environmentId, {
      title: Constants.expoConfig?.name ?? "",
      subtitle: m(msg("Agent work in progress")),
      activeCount: 1,
      updatedAt,
      activities: [
        {
          environmentId: "",
          threadId: "",
          projectTitle: input.projectTitle,
          threadTitle: input.threadTitle,
          modelTitle: "",
          phase: "starting",
          status: m(msg({ context: "agent status" })`Connecting`),
          updatedAt,
          deepLink: "/",
        },
      ],
    });
    await registerNewCard(input.environmentId);
  });
}

export function installDirectLiveActivity() {
  if (!directBundleId) return () => {};
  const update = () => enqueue(refresh);
  const stopTargets = appAtomRegistry.subscribe(directPush.targets, update, { immediate: true });
  let last = enabled();
  const stopPreferences = appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
    const next = enabled();
    if (next === last) return;
    last = next;
    update();
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") update();
  });
  return () => {
    stopTargets();
    stopPreferences();
    appState.remove();
  };
}
