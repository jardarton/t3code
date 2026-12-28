import { createDirectPush } from "@t3tools/client-runtime/state/direct-push";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";

export const directBundleId =
  Platform.OS === "ios" && Constants.expoConfig?.extra?.directPush === true
    ? Constants.expoConfig.ios?.bundleIdentifier
    : undefined;

export const directPush = createDirectPush({
  registry: appAtomRegistry,
  bundleId: directBundleId,
  configs: environmentServerConfigsAtom,
  session: environmentSession.sessionStateValueAtom,
  command: serverEnvironment.registerDirectPush,
  onlyWhenNeeded: Atom.make((get) => {
    const result = get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(result) && !result.waiting
      ? result.value.notificationsOnlyWhenNeeded === true
      : null;
  }),
  async readToken(observed) {
    if (!(await Notifications.getPermissionsAsync()).granted) return null;
    if (observed) return observed;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const token = await Promise.race([
        Notifications.getDevicePushTokenAsync(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 15000);
        }),
      ]);
      return token?.type === "ios" ? token.data : undefined;
    } finally {
      clearTimeout(timer);
    }
  },
});

export function installDirectPush() {
  if (!directBundleId) return () => {};
  const stop = directPush.start();
  const listener = Notifications.addPushTokenListener((token) => {
    if (token.type === "ios") directPush.rotate(token.data);
  });
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") void directPush.refresh();
  });
  return () => {
    stop();
    listener.remove();
    subscription.remove();
  };
}
