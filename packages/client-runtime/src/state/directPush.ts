import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import type { DirectPushRegistration, ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { runAtomCommand, type AtomCommand } from "./runtime.ts";

export function createDirectPush<Failure>(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly command: AtomCommand<
    { environmentId: EnvironmentId; input: DirectPushRegistration },
    boolean,
    Failure
  > & {
    permissionAtom(environmentId: EnvironmentId): Atom.Atom<boolean>;
  };
  readonly configs: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>;
  readonly session: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<AuthSessionState, "authenticated" | "sessionId"> | null>;
  readonly onlyWhenNeeded: Atom.Atom<boolean | null>;
  readonly bundleId: string | undefined;
  readonly readToken: (observed?: string) => Promise<string | null | undefined>;
}) {
  const { registry, command, bundleId } = options;
  const ready = Atom.make(false).pipe(Atom.keepAlive);
  const targets = Atom.make((get) => {
    const ids = new Map<EnvironmentId, string>();
    if (bundleId) {
      for (const [id, config] of get(options.configs)) {
        if (config.directPushBundleId !== bundleId || !get(command.permissionAtom(id))) continue;
        const session = get(options.session(id));
        if (session?.authenticated && session.sessionId) ids.set(id, session.sessionId);
      }
    }
    return ids;
  });
  const available = Atom.make((get) => get(targets).size > 0);
  let active = false;
  let pending: Promise<void> | undefined;
  let dirty = false;
  let lastTargets = new Map<EnvironmentId, string>();
  let rotatedToken: string | undefined;

  async function synchronize() {
    const destinations = registry.get(targets);
    const onlyWhenNeeded = registry.get(options.onlyWhenNeeded);
    if (!destinations.size || onlyWhenNeeded === null) {
      registry.set(ready, false);
      return;
    }
    const token = await options.readToken(rotatedToken);
    if (!active || dirty) return;
    rotatedToken = undefined;
    if (token === undefined) return;
    const results = await Promise.all(
      Array.from(destinations, async ([environmentId, sessionId]) => {
        if (registry.get(options.session(environmentId))?.sessionId !== sessionId) return false;
        const result = await runAtomCommand(registry, command, {
          environmentId,
          input: { token, onlyWhenNeeded },
        });
        return result._tag === "Success" && result.value;
      }),
    );
    if (active && !dirty) registry.set(ready, token !== null && results.some(Boolean));
  }

  function refresh() {
    dirty = true;
    pending ??= Promise.resolve().then(async () => {
      while (active && dirty) {
        dirty = false;
        await synchronize().catch(() => registry.set(ready, false));
      }
      pending = undefined;
    });
    return pending;
  }

  function start() {
    if (!bundleId) return () => {};
    active = true;
    const stopTargets = registry.subscribe(
      targets,
      (next) => {
        if (
          next.size === lastTargets.size &&
          Array.from(next).every(([id, session]) => lastTargets.get(id) === session)
        )
          return;
        lastTargets = next;
        void refresh();
      },
      { immediate: true },
    );
    const stopPreference = registry.subscribe(options.onlyWhenNeeded, () => void refresh(), {
      immediate: true,
    });
    return () => {
      active = false;
      stopTargets();
      stopPreference();
    };
  }
  return {
    targets,
    available,
    ready,
    start,
    refresh,
    rotate(token: string) {
      rotatedToken = token;
      void refresh();
    },
  };
}
