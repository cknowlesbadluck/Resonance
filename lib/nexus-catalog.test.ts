import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { listNexusCapabilitiesFromCatalog, resolveNexusCapabilities } from "./nexus-catalog";
import type { NexusCapability } from "../src/nexus/types";

const bindGitHub = (capability: NexusCapability) => (capability.providerId === "GitHub" ? "github" : undefined);

const capabilityMigration = readFileSync(
  new URL("../supabase/migrations/20261111000000_nexus_capabilities_sync.sql", import.meta.url),
  "utf8",
);
const capabilityPolicyMigration = readFileSync(
  new URL("../supabase/migrations/20261112093000_nexus_capability_policy_consolidation.sql", import.meta.url),
  "utf8",
);

describe("catalog → NexusCapability", () => {
  it("maps catalog entries to the NexusCapability shape", () => {
    const list = listNexusCapabilitiesFromCatalog();
    expect(list.length).toBeGreaterThan(0);
    expect(list[0]).toMatchObject({
      id: expect.any(String),
      key: expect.any(String),
      name: expect.any(String),
      requiredPermissions: expect.any(Array),
      risk: expect.any(String),
    });
    expect(list[0].kind).toBeDefined();
  });

  it("resolves dependencies into a NexusCapability list", () => {
    const result = resolveNexusCapabilities(["skill.ios-swiftui"]);
    expect(result.missing).toEqual([]);
    expect(result.unavailable).toEqual([]);
    expect(result.resolved.map((c) => c.key)).toEqual(["tool.github", "skill.ios-swiftui"]);
  });

  it("preserves planned as availability", () => {
    const result = resolveNexusCapabilities(["integration.kora"]);
    expect(result.resolved).toEqual([]);
    expect(result.unavailable).toEqual(["integration.kora"]);
  });

  it("derives risk from declared grants instead of a constant", () => {
    const risks = new Set(listNexusCapabilitiesFromCatalog().map((c) => c.risk));
    expect(risks.size).toBeGreaterThan(1);
    const github = listNexusCapabilitiesFromCatalog().find((c) => c.id === "tool.github");
    // repo.write → modify, pr.write → create_pr ⇒ high
    expect(github?.risk).toBe("high");
  });

  it("marks capabilities with no bound adapter as not executable, with a reason", () => {
    const unbound = listNexusCapabilitiesFromCatalog();
    expect(unbound.every((c) => c.executable === false)).toBe(true);
    expect(unbound[0].unexecutableReason).toContain("No adapter is bound");

    const bound = listNexusCapabilitiesFromCatalog(bindGitHub);
    const github = bound.find((c) => c.id === "tool.github");
    expect(github?.executable).toBe(true);
    expect(github?.adapterId).toBe("github");
    expect(github?.unexecutableReason).toBeUndefined();
  });

  it("passes the fully hydrated capability to custom adapter bindings", () => {
    const bound = listNexusCapabilitiesFromCatalog((capability) =>
      capability.kind === "tool" && capability.requiredPermissions.includes("repo.write")
        ? "write-capable-tool"
        : undefined,
    );
    const github = bound.find((capability) => capability.id === "tool.github");
    expect(github?.adapterId).toBe("write-capable-tool");
  });

  it("does not expose the catalog dependency arrays to caller mutation", () => {
    const listed = listNexusCapabilitiesFromCatalog();
    const skill = listed.find((capability) => capability.id === "skill.ios-swiftui");
    skill?.dependencies?.splice(0);

    const resolved = resolveNexusCapabilities(["skill.ios-swiftui"]);
    expect(resolved.resolved.map((capability) => capability.key)).toEqual([
      "tool.github",
      "skill.ios-swiftui",
    ]);
  });

  it("uses one read policy and separate project-member write policies", () => {
    expect(capabilityPolicyMigration).toContain("CREATE POLICY nexus_capabilities_read");
    expect(capabilityPolicyMigration).toContain("CREATE POLICY nexus_capabilities_member_insert");
    expect(capabilityPolicyMigration).toContain("CREATE POLICY nexus_capabilities_member_update");
    expect(capabilityPolicyMigration).toContain("CREATE POLICY nexus_capabilities_member_delete");
    expect(capabilityPolicyMigration.match(/CREATE POLICY/g)?.length).toBe(4);
    expect(capabilityPolicyMigration).not.toMatch(/FOR ALL|TO anon/i);
  });

  it("seeds providers against both the live and checked-in providers schemas (#262)", () => {
    // Live shape has (name, type, metadata); the checked-in core schema has
    // (key, name, category, metadata) with key/category NOT NULL and no type
    // column. The migration must reconcile both or a clean db reset fails.
    expect(capabilityMigration).toContain(
      "alter table public.providers add column if not exists type text",
    );
    expect(capabilityMigration).toContain("information_schema.columns");
    expect(capabilityMigration).toContain("column_name = 'key'");
    expect(capabilityMigration).toContain(
      "INSERT INTO public.providers (key, name, category, type, metadata)",
    );
    expect(capabilityMigration).toContain("INSERT INTO public.providers (name, type, metadata)");
    expect(capabilityMigration).toContain("existing.metadata->>'key'");
    expect(capabilityMigration).not.toMatch(/ON CONFLICT\s*\(key\)/i);
  });

  it("preserves existing global capability availability and permission settings", () => {
    const updates = capabilityMigration.match(/UPDATE public\.nexus_capabilities[\s\S]*?;/g) ?? [];
    expect(updates.length).toBe(14);
    for (const update of updates) {
      expect(update).not.toMatch(/\b(risk|availability|version|tags|dependencies|required_permissions)\s*=/i);
      expect(update).toContain("provider_id = COALESCE(provider_id, p_id)");
    }
  });

  it("keeps the global catalog read-only to authenticated clients", () => {
    expect(capabilityMigration).toContain("DROP POLICY IF EXISTS nexus_capabilities_member_all");
    expect(capabilityMigration).toContain("CREATE POLICY nexus_capabilities_global_read");
    expect(capabilityMigration).toContain("FOR SELECT TO authenticated");
    expect(capabilityMigration).toContain("CREATE POLICY nexus_capabilities_member_write");
    expect(capabilityMigration).toContain("REVOKE ALL ON TABLE public.nexus_capabilities FROM anon, authenticated");
    expect(capabilityMigration).not.toMatch(/GRANT\s+[^;]+\s+TO\s+anon/i);
    expect(capabilityMigration).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.nexus_capabilities TO authenticated");
    expect(capabilityMigration).not.toMatch(/CREATE POLICY[^;]+TO public/i);
  });

  it("preserves legacy capability tables until their data is migrated", () => {
    expect(capabilityMigration.toLowerCase()).not.toContain("drop table if exists public.capabilities");
    expect(capabilityMigration.toLowerCase()).not.toContain("drop table if exists public.capability_dependencies");
  });

  it("allows planned capabilities before seeding the catalog", () => {
    expect(capabilityMigration).toContain("check (availability in ('available', 'degraded', 'unavailable', 'planned'))");
  });

  it("reports missing dependencies instead of fabricating them", () => {
    const result = resolveNexusCapabilities(["missing.capability"]);
    expect(result.resolved).toEqual([]);
    expect(result.missing).toEqual(["missing.capability"]);
  });
});
