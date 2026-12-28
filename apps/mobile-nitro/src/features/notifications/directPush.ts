import { createDirectPush } from "@t3tools/client-runtime/state/direct-push";
import * as Atom from "effect/reactivity/Atom";
import { preferencesAtom, preferencesLoadedAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { directBundleId, readNotificationPermission, readPushToken } from "./pushRegistration.ts";

export const directPush = createDirectPush({
  registry: appAtomRegistry,
  bundleId: directBundleId,
  configs: environmentServerConfigsAtom,
  session: environmentSession.sessionStateValueAtom,
  command: serverEnvironment.registerDirectPush,
  onlyWhenNeeded: Atom.make((get) =>
    get(preferencesLoadedAtom) ? get(preferencesAtom).notificationsOnlyWhenNeeded : null,
  ),
  async readToken() {
    return (await readNotificationPermission()) === "granted"
      ? ((await readPushToken()) ?? undefined)
      : null;
  },
});
