import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT, ...directConfig }),
}));

const directConfig = vi.hoisted(() => ({}) as Record<string, string>);

afterEach(() => {
  for (const key of Object.keys(directConfig)) delete directConfig[key];
  vi.unstubAllEnvs();
});

it("requires a signing team and isolates custom push builds from upstream updates", async () => {
  directConfig.T3CODE_IOS_BUNDLE_ID = "org.example.fork";
  vi.stubEnv("T3CODE_IOS_BUNDLE_ID", directConfig.T3CODE_IOS_BUNDLE_ID);
  await expect(loadConfig("production")).rejects.toThrow("T3CODE_IOS_TEAM_ID");
  directConfig.T3CODE_IOS_TEAM_ID = "EXAMPLE123";
  vi.stubEnv("T3CODE_IOS_TEAM_ID", directConfig.T3CODE_IOS_TEAM_ID);
  const config = await loadConfig("production");
  expect(config.ios?.bundleIdentifier).toBe("org.example.fork");
  expect(config.ios?.appleTeamId).toBe("EXAMPLE123");
  expect(config.extra?.directPush).toBe(true);
  expect([config.name, config.scheme]).toEqual(["Trådvesenet", "traadvesenet"]);
  expect(config.updates?.enabled).toBe(false);
  expect(config.plugins).toContainEqual([
    "expo-notifications",
    expect.objectContaining({ mode: "development" }),
  ]);
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});
