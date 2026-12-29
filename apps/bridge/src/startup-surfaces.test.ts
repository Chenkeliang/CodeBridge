import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { supportedAgentSetupManifests } from "@codebridge/agent-registry";
import { defaultConfig } from "@codebridge/core";
import { resolveStartupSurfaces } from "./startup-surfaces.js";

describe("startup surfaces", () => {
  it("starts the Core API without requiring a messaging channel", () => {
    const config = defaultConfig();
    config.web = { enabled: false };

    expect(resolveStartupSurfaces(config)).toEqual({
      web: false,
      feishu: false,
      telegram: false,
    });
  });

  it("enables Web independently from Feishu and Telegram", () => {
    const config = defaultConfig();
    config.web = { enabled: true };

    expect(resolveStartupSurfaces(config)).toEqual({
      web: true,
      feishu: false,
      telegram: false,
    });
  });

  it("allows a one-time Web startup without changing persistent config", () => {
    const config = defaultConfig();

    expect(resolveStartupSurfaces(config, { web: true }).web).toBe(true);
  });

  it("keeps assistant scheduling independent from the Web management surface",()=>{
    const source=readFileSync(new URL("./cli.ts",import.meta.url),"utf8");
    expect(source).toContain("personal = new PersonalAssistant(");
    expect(source).toContain("personal:surfaces.web ? personal : undefined");
    expect(source).toContain("tasks.start(); personal?.schedule()");
  });

  it("keeps OpenCode in the configurable Agent registry and forwards Session config", () => {
    expect(
      supportedAgentSetupManifests.some((manifest) => manifest.agentId === "opencode"),
    ).toBe(true);

    const source = readFileSync(new URL("./cli.ts", import.meta.url), "utf8");

    expect(source).toContain("supportedAgentSetupManifests");
    expect(source).toContain("projectSetupState({");
    expect(source).toContain("effort: linkedSession?.effort ?? undefined");
    expect(source).toContain("acpConfig: linkedSession?.configOverrides");
  });
});
