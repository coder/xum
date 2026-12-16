// Property test (tear pbt under bun test) for the skill popover's sections and badge.
// Authority: decision by Thomas Kosiewski, 2026-12-10 (the skills a session loaded show at the top
// of the skill list; a loaded skill moves to the top, it is not shown twice); SkillIndicator.tsx
// ("skills organized by scope (Project, Global, Built-in)"); skillLookupName.ts findInvocableSkill
// ("A qualified `<plugin>:<skill>` also selects that plugin's skill when it won its bare name and
// is listed bare"); StreamingMessageAggregator.ts, which keys loaded skills by name in first-load
// order and records a slash-command load as "(loaded via /<name>)".
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { LoadedSkill } from "@/browser/utils/messages/StreamingMessageAggregator";
import type { AgentSkillScope, InvocableSkill } from "@/common/types/agentSkill";
import { getSkillPopoverSections, loadedSkillCount } from "./skillPopoverSections";

const SEED = 1;
const NAMES = ["tdd", "init", "review", "deploy", "lint"] as const;
// "undefined" is a plugin name the plugin-name grammar admits.
const PLUGINS = ["pstack", "kit", "undefined"] as const;
const SCOPES: readonly AgentSkillScope[] = ["project", "global", "built-in"];

/** An available skill as listInvocableSkills lists it, with the structure the rule reads. */
interface Available {
  skill: InvocableSkill;
  name: number;
  /** 0: no plugin; else PLUGINS[plugin - 1]. */
  plugin: number;
  /** A shadowed plugin skill, listed as `<plugin>:<skill>`. */
  qualified: boolean;
}
/** A load as the aggregator records it: by bare name (plugin 0) or as `<plugin>:<skill>`. */
interface Load {
  skill: LoadedSkill;
  name: number;
  plugin: number;
}
const lookupName = (name: number, plugin: number): string =>
  plugin === 0 ? NAMES[name] : `${PLUGINS[plugin - 1]}:${NAMES[name]}`;

const availableGen = gen
  .array(
    gen.tuple(
      gen.int(0, NAMES.length - 1),
      gen.int(0, PLUGINS.length),
      gen.bool(),
      gen.int(0, 2),
      gen.bool()
    ),
    { maxLength: 8 }
  )
  .map((drawn): Available[] => {
    // The legal lists: "every winning skill under its bare name" (one per bare name, the first),
    // "then each shadowed plugin skill under its qualified name": a plugin skill whose bare name
    // another plugin's (or no plugin's) skill won, once per plugin.
    const out: Available[] = [];
    for (const [name, plugin, wantsQualified, scope, displayName] of drawn) {
      const qualified = wantsQualified && plugin > 0;
      const winner = out.find((entry) => !entry.qualified && entry.name === name);
      const legal = qualified
        ? winner !== undefined &&
          winner.plugin !== plugin &&
          !out.some((entry) => entry.qualified && entry.name === name && entry.plugin === plugin)
        : winner === undefined;
      if (!legal) continue;
      const listed = lookupName(name, qualified ? plugin : 0);
      out.push({
        skill: {
          name: listed,
          description: `Listed ${listed}`,
          scope: SCOPES[scope],
          ...(plugin > 0 ? { pluginName: PLUGINS[plugin - 1] } : {}),
          ...(displayName ? { displayName: `${NAMES[name]} (display)` } : {}),
        },
        name,
        plugin,
        qualified,
      });
    }
    return out;
  });
const loadsGen = gen
  .array(
    gen.tuple(gen.int(0, NAMES.length - 1), gen.int(0, PLUGINS.length), gen.bool(), gen.int(0, 2)),
    {
      maxLength: 8,
    }
  )
  .map((drawn): Load[] => {
    const out: Load[] = [];
    for (const [name, plugin, slash, scope] of drawn) {
      const loaded = lookupName(name, plugin);
      // Loaded skills have unique names: the aggregator keys them by name, at their first load.
      if (out.some((entry) => entry.skill.name === loaded)) continue;
      out.push({
        skill: {
          name: loaded,
          description: slash ? `(loaded via /${loaded})` : `Read ${loaded}`,
          scope: SCOPES[scope],
        },
        name,
        plugin,
      });
    }
    return out;
  });

/**
 * The fold: a bare load selects the skill listed bare under its name; a load through a plugin
 * selects that plugin's skill of that name, listed bare or qualified.
 */
const selected = (available: readonly Available[], load: Load): Available | undefined =>
  available.find(
    (entry) =>
      entry.name === load.name &&
      (load.plugin === 0 ? !entry.qualified : entry.plugin === load.plugin)
  );

const names = (skills: readonly InvocableSkill[]) => skills.map((skill) => skill.name);

propTest(
  "the popover shows loaded skills first, every skill once, the rest by scope",
  { seed: SEED },
  property(availableGen, loadsGen, (available, loads, cx) => {
    const sections = getSkillPopoverSections(
      structuredClone(loads.map((load) => load.skill)),
      structuredClone(available.map((entry) => entry.skill))
    );
    // "Loaded in first-load order": one row per selected skill (its listed descriptor) or per
    // load that selects none (its own descriptor), in first-load order.
    const shown = new Set<Available>();
    const rows: InvocableSkill[] = [];
    for (const load of loads) {
      const entry = selected(available, load);
      if (entry === undefined) rows.push(load.skill);
      else if (!shown.has(entry)) {
        shown.add(entry);
        rows.push(entry.skill);
      }
    }
    cx.collect(
      loads.length === 0 ? "nothing loaded" : rows.length < loads.length ? "folded" : "loaded"
    );
    const loadedSection = sections.find((section) => section.key === "loaded");
    // "Loaded first": the Loaded section is first, exactly when something is loaded.
    expect(sections[0]?.key === "loaded", "loaded-section-first-iff-loaded").toBe(loads.length > 0);
    expect(
      sections.filter((section) => section.key === "loaded").length,
      "one-loaded-section"
    ).toBe(loads.length > 0 ? 1 : 0);
    expect(loadedSection?.skills ?? [], "loaded-rows").toEqual(rows);
    expect(loadedSkillCount(sections), "badge-counts-loaded-rows").toBe(rows.length);
    // "Nothing lost or duplicated": every available skill appears exactly once.
    const listed = sections.flatMap((section) => section.skills);
    for (const entry of available) {
      expect(
        listed.filter((skill) => skill.name === entry.skill.name).length,
        `listed-once:${entry.skill.name}`
      ).toBe(1);
    }
    // "Unloaded keep scope order": Project, Global, Built-in, each in discovery order, none empty.
    const expectedScopes = SCOPES.map((key) => ({
      key,
      skills: names(
        available
          .filter((entry) => !shown.has(entry) && entry.skill.scope === key)
          .map((entry) => entry.skill)
      ),
    })).filter((section) => section.skills.length > 0);
    expect(
      sections
        .filter((section) => section.key !== "loaded")
        .map((section) => ({ key: section.key, skills: names(section.skills) })),
      "scope-sections"
    ).toEqual(expectedScopes);
  })
);

const skill = (
  name: string,
  scope: AgentSkillScope,
  extra: Partial<InvocableSkill> = {}
): InvocableSkill => ({
  name,
  description: `Listed ${name}`,
  scope,
  ...extra,
});
const loaded = (name: string, description = `Read ${name}`): LoadedSkill => ({
  name,
  description,
  scope: "project",
});

// The edges the docblock names, as examples with their answers.
const EDGES: ReadonlyArray<{
  loads: LoadedSkill[];
  available: InvocableSkill[];
  rows: string[];
  rest: string[];
}> = [
  // A read of `pstack:tdd`, whose plugin won the bare name, then of `init`: Loaded [tdd, init].
  {
    loads: [loaded("pstack:tdd"), loaded("init")],
    available: [skill("init", "project"), skill("tdd", "global", { pluginName: "pstack" })],
    rows: ["Listed tdd", "Listed init"],
    rest: [],
  },
  // A bare and a qualified read of one winner share one row.
  {
    loads: [loaded("pstack:tdd"), loaded("tdd")],
    available: [skill("tdd", "global", { pluginName: "pstack" }), skill("init", "built-in")],
    rows: ["Listed tdd"],
    rest: ["init"],
  },
  // A shadowed plugin skill, listed and read as `kit:tdd`, selects itself.
  {
    loads: [loaded("kit:tdd")],
    available: [skill("tdd", "project"), skill("kit:tdd", "global", { pluginName: "kit" })],
    rows: ["Listed kit:tdd"],
    rest: ["tdd"],
  },
  // A slash command's "(loaded via /lint)" does not replace the listed description.
  {
    loads: [loaded("lint", "(loaded via /lint)")],
    available: [skill("lint", "project"), skill("init", "global")],
    rows: ["Listed lint"],
    rest: ["init"],
  },
  // A loaded skill no longer available keeps its own descriptor and counts.
  {
    loads: [loaded("gone")],
    available: [skill("init", "project")],
    rows: ["Read gone"],
    rest: ["init"],
  },
  // A plugin named `undefined` whose skill is gone selects no other source's `tdd`.
  {
    loads: [loaded("undefined:tdd")],
    available: [skill("tdd", "project")],
    rows: ["Read undefined:tdd"],
    rest: ["tdd"],
  },
  // Discovered Built-in, Global, Project, Project: shown Project, Project, Global, Built-in.
  {
    loads: [],
    available: [
      skill("review", "built-in"),
      skill("deploy", "global"),
      skill("init", "project"),
      skill("lint", "project"),
    ],
    rows: [],
    rest: ["init", "lint", "deploy", "review"],
  },
];

propTest(
  "the popover's documented edges",
  { seed: SEED, maxRuns: EDGES.length * 3 },
  property(gen.int(0, EDGES.length - 1), (index) => {
    const edge = EDGES[index];
    const sections = getSkillPopoverSections(edge.loads, edge.available);
    const loadedRows = sections.find((section) => section.key === "loaded")?.skills ?? [];
    expect(
      loadedRows.map((row) => row.description),
      `edge-${index}-loaded-rows`
    ).toEqual(edge.rows);
    expect(loadedSkillCount(sections), `edge-${index}-badge`).toBe(edge.rows.length);
    expect(
      names(
        sections.filter((section) => section.key !== "loaded").flatMap((section) => section.skills)
      ),
      `edge-${index}-rest`
    ).toEqual(edge.rest);
  })
);
