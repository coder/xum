/**
 * This oracle owns the skill popover's promise that the skills a session loaded show at the top
 * of the list, checked on the sections that `getSkillPopoverSections(loadedSkills,
 * availableSkills)` returns and the badge that `loadedSkillCount(sections)` counts. It owns
 * `src/browser/components/SkillIndicator/skillPopoverSections.ts`.
 *
 * ```ts
 * getSkillPopoverSections([review, tdd], [tdd, init, review])
 *   // → first a Loaded section [review, tdd], then the scope sections with init alone
 *   // → every available skill once: tdd and review leave their scope sections
 * getSkillPopoverSections([pstack:tdd, tdd], [tdd of plugin pstack]) // → Loaded [tdd], badge 1
 * getSkillPopoverSections([lint "(loaded via /lint)"], [lint, init]) // → Loaded [lint as listed]
 * getSkillPopoverSections([gone], [init]) // → Loaded [gone as loaded], then init
 * ```
 *
 * Why must a read of `pstack:tdd` and then of `init` show Loaded [tdd, init], when the obvious
 * fold shows [init, tdd]? A plugin skill that won its bare name is listed as `tdd`, while its
 * qualified read is recorded as `pstack:tdd`. A fold that deletes the qualified name from the set
 * of loaded names and adds the bare one moves the row behind every later load.
 *
 * Three parts make the behavior. The fold: a loaded name selects the available skill listed under
 * that name, and a qualified `<plugin>:<skill>` also selects that plugin's skill listed bare. The
 * Loaded section: one row per selected skill, or per loaded skill that selects none, in
 * first-load order. The scope sections: every other available skill under Project, Global and
 * Built-in.
 *
 * "Loaded first": for every loaded/available pair, every loaded skill name after the fold has
 * exactly one row in the first section, before every not-loaded skill, and the badge counts those
 * rows; with nothing loaded there is no Loaded section and the badge is 0. "Nothing lost or
 * duplicated": every available skill appears exactly once across the sections. "Unloaded keep
 * scope order": the not-loaded skills sit in Project, Global and Built-in sections, in that order,
 * each in discovery order, and no section is empty (the component's "skills organized by scope
 * (Project, Global, Built-in)"). "Loaded in first-load order": the Loaded rows come in first-load
 * order, and a row shows the available skill's descriptor when a loaded name selects one, else
 * the loaded skill's own. The edges: a shadowed plugin skill is listed and read as
 * `<plugin>:<skill>` and selects itself; a slash command records "(loaded via /name)", which must
 * not replace the listed description; a loaded skill no longer available still gets a row and
 * counts in the badge. A broken law shows as a loaded skill the user scrolls to find, a skill
 * listed twice or never, or a badge that disagrees with the list.
 *
 * The model reads the plan's structure, never a name's spelling: each available skill is a skill
 * name, a plugin or none, and whether it is listed bare or qualified; each load is a skill name
 * and the plugin it was read through, or none. A bare load selects the skill listed bare under
 * its name; a load through a plugin selects that plugin's skill of that name, bare or qualified.
 * Histories draw up to eight available skills from five names and three plugins (one named
 * `undefined`, which the plugin-name grammar admits) in any scope and discovery order, and up to
 * eight reads or slash-command loads by bare or qualified name; `resolve` keeps the lists
 * `listInvocableSkills` makes. Constructions reach each state below. The driver passes copies of
 * the plan's descriptors and records the sections and the badge; each check compares one law.
 *
 * Limits: the rendering (headings, check marks, the scope label) is the component's and is not
 * driven. Loaded skills have unique names, as the aggregator keys them by name.
 */

import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type GeneratedHistories,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  getSkillPopoverSections,
  loadedSkillCount,
  type SkillPopoverSection,
} from "@/browser/components/SkillIndicator/skillPopoverSections";
import type { LoadedSkill } from "@/browser/utils/messages/StreamingMessageAggregator";
import type { AgentSkillScope, InvocableSkill } from "@/common/types/agentSkill";

const DECISION =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10: the skills a session loaded show at the top of the skill list";
const SCOPE_DOC = 'SkillIndicator.tsx: "skills organized by scope (Project, Global, Built-in)"';
const FOLD_DOC =
  'skillLookupName.ts findInvocableSkill: "A qualified `<plugin>:<skill>` also selects that plugin\'s skill when it won its bare name and is listed bare"';
const LOADED_DOC =
  'StreamingMessageAggregator.ts keeps loaded skills in a Map keyed by name (first-load order) and records a slash-command load as "(loaded via /<name>)"';

// ---------------------------------------------------------------------------------------------
// Histories: available skills drawn from a few names and plugins, and loads of those names.
// ---------------------------------------------------------------------------------------------

const NAMES = ["tdd", "init", "review", "deploy", "lint"] as const;
const PLUGINS = ["pstack", "kit", "undefined"] as const;
// The documented scope order, which the model groups by.
const SCOPE_ORDER: readonly AgentSkillScope[] = ["project", "global", "built-in"];
const MAX_SKILLS = 8;

interface AvailableHistory {
  name: number;
  /** 0: not a plugin skill; else PLUGINS[plugin - 1]. */
  plugin: number;
  /** A shadowed plugin skill, listed as `<plugin>:<skill>` (a plugin skill only). */
  qualified: boolean;
  scope: number;
  displayName: boolean;
  /** 0: absent; 1: true; 2: false. */
  advertise: number;
}

interface LoadHistory {
  name: number;
  /** 0: loaded by its bare name; else by `<PLUGINS[plugin - 1]>:<skill>`. */
  plugin: number;
  /** Loaded via slash command (a skill snapshot), else via agent_skill_read. */
  slash: boolean;
  scope: number;
}

interface SectionsHistory {
  available: AvailableHistory[];
  loads: LoadHistory[];
}

const nameArb = fc.nat({ max: NAMES.length - 1 });
const pluginArb = fc.nat({ max: PLUGINS.length });
const scopeArb = fc.nat({ max: SCOPE_ORDER.length - 1 });
const historyArb: fc.Arbitrary<SectionsHistory> = fc.record({
  available: fc.array(
    fc.record({
      name: nameArb,
      plugin: pluginArb,
      qualified: fc.boolean(),
      scope: scopeArb,
      displayName: fc.boolean(),
      advertise: fc.nat({ max: 2 }),
    }),
    { maxLength: MAX_SKILLS }
  ),
  loads: fc.array(
    fc.record({ name: nameArb, plugin: pluginArb, slash: fc.boolean(), scope: scopeArb }),
    { maxLength: MAX_SKILLS }
  ),
});

/** An available skill as `listInvocableSkills` lists it, with the structure the model reads. */
interface AvailableEntry {
  skill: InvocableSkill;
  name: number;
  plugin: number;
  qualified: boolean;
}

/** A loaded skill as the aggregator records it, with the structure the model reads. */
interface LoadEntry {
  skill: LoadedSkill;
  name: number;
  plugin: number;
  slash: boolean;
}

interface SectionsPlan {
  available: AvailableEntry[];
  loads: LoadEntry[];
}

const lookupName = (name: number, plugin: number): string =>
  plugin === 0 ? NAMES[name] : `${PLUGINS[plugin - 1]}:${NAMES[name]}`;
const isQualified = (entry: AvailableHistory): boolean => entry.qualified && entry.plugin > 0;

/**
 * The legal lists: `listInvocableSkills` lists "every winning skill under its bare name", so one
 * skill per bare name (the first drawn), "then each shadowed plugin skill under its qualified
 * name": a plugin skill whose bare name another skill won, once per plugin (ShadowedPluginSkills:
 * a qualified name an earlier candidate resolved, the winner's included, is not listed again).
 * The aggregator keeps one loaded skill per name, at its first load.
 */
function resolve(history: SectionsHistory): SectionsPlan {
  const isFirst = (index: number, same: (other: AvailableHistory) => boolean): boolean =>
    history.available.findIndex(same) === index;
  const available = history.available.flatMap((entry, index): AvailableEntry[] => {
    const qualified = isQualified(entry);
    const sameBare = (other: AvailableHistory) => !isQualified(other) && other.name === entry.name;
    const winner = history.available.find(sameBare);
    const legal = qualified
      ? winner !== undefined &&
        winner.plugin !== entry.plugin &&
        isFirst(
          index,
          (other) =>
            isQualified(other) && other.name === entry.name && other.plugin === entry.plugin
        )
      : isFirst(index, sameBare);
    if (!legal) return [];
    const name = lookupName(entry.name, qualified ? entry.plugin : 0);
    const skill: InvocableSkill = {
      name,
      description: `Listed ${name}`,
      scope: SCOPE_ORDER[entry.scope],
      ...(entry.plugin > 0 ? { pluginName: PLUGINS[entry.plugin - 1] } : {}),
      ...(entry.displayName ? { displayName: `${NAMES[entry.name]} (display)` } : {}),
      ...(entry.advertise > 0 ? { advertise: entry.advertise === 1 } : {}),
    };
    return [{ skill, name: entry.name, plugin: entry.plugin, qualified }];
  });
  const loads: LoadEntry[] = [];
  for (const load of history.loads) {
    const name = lookupName(load.name, load.plugin);
    if (loads.some((other) => other.skill.name === name)) continue;
    loads.push({
      skill: {
        name,
        description: load.slash ? `(loaded via /${name})` : `Read ${name}`,
        scope: SCOPE_ORDER[load.scope],
      },
      name: load.name,
      plugin: load.plugin,
      slash: load.slash,
    });
  }
  return { available, loads };
}

// ---------------------------------------------------------------------------------------------
// The model: the fold, the Loaded section, the scope sections.
// ---------------------------------------------------------------------------------------------

/** The available skill a load selects (the fold), from the plan's structure alone. */
function selected(plan: SectionsPlan, load: LoadEntry): AvailableEntry | undefined {
  return plan.available.find(
    (entry) =>
      entry.name === load.name &&
      (load.plugin === 0 ? !entry.qualified : entry.plugin === load.plugin)
  );
}

interface Expected {
  /** The Loaded rows, in first-load order. */
  loaded: InvocableSkill[];
  /** The scope sections in documented order, empty ones omitted. */
  scopes: { key: AgentSkillScope; skills: InvocableSkill[] }[];
  availableNames: string[];
}

function model(plan: SectionsPlan): Expected {
  const shown = new Set<AvailableEntry>();
  const loaded: InvocableSkill[] = [];
  for (const load of plan.loads) {
    const entry = selected(plan, load);
    if (entry === undefined) loaded.push(load.skill);
    else if (!shown.has(entry)) {
      shown.add(entry);
      loaded.push(entry.skill);
    }
  }
  const scopes = SCOPE_ORDER.map((key) => ({
    key,
    skills: plan.available
      .filter((entry) => !shown.has(entry) && entry.skill.scope === key)
      .map((entry) => entry.skill),
  })).filter((section) => section.skills.length > 0);
  return { loaded, scopes, availableNames: plan.available.map((entry) => entry.skill.name) };
}

// ---------------------------------------------------------------------------------------------
// Reach: the states the laws need, read from the plan.
// ---------------------------------------------------------------------------------------------

const STATES = [
  "no skill loaded",
  "a qualified read folded onto its bare-name winner",
  "a shadowed plugin skill loaded by its qualified name",
  "a loaded skill missing from the available list",
  "a slash-command load of an available skill",
  "every available skill loaded",
  "two loads of one available skill",
  "loaded in another order than discovered",
  "not-loaded skills discovered out of scope order",
  "a scope whose skills are all loaded",
] as const;
type SectionsState = (typeof STATES)[number];

const isIncreasing = (values: readonly number[]): boolean =>
  values.every((value, index) => index === 0 || values[index - 1] < value);
const isNonDecreasing = (values: readonly number[]): boolean =>
  values.every((value, index) => index === 0 || values[index - 1] <= value);

function reached(plan: SectionsPlan): SectionsState[] {
  const picks = plan.loads.map((load) => ({ load, entry: selected(plan, load) }));
  const loadedEntries = new Set(picks.flatMap((pick) => (pick.entry ? [pick.entry] : [])));
  const notLoaded = plan.available.filter((entry) => !loadedEntries.has(entry));
  const scopeRank = (entry: AvailableEntry) => SCOPE_ORDER.indexOf(entry.skill.scope);
  const firstLoadOrder = [...loadedEntries].map((entry) => plan.available.indexOf(entry));
  const states: SectionsState[] = [];
  if (plan.loads.length === 0) states.push("no skill loaded");
  if (picks.some((pick) => pick.load.plugin > 0 && pick.entry?.qualified === false))
    states.push("a qualified read folded onto its bare-name winner");
  if (picks.some((pick) => pick.load.plugin > 0 && pick.entry?.qualified === true))
    states.push("a shadowed plugin skill loaded by its qualified name");
  if (picks.some((pick) => pick.entry === undefined))
    states.push("a loaded skill missing from the available list");
  if (picks.some((pick) => pick.load.slash && pick.entry !== undefined))
    states.push("a slash-command load of an available skill");
  if (plan.available.length > 0 && notLoaded.length === 0)
    states.push("every available skill loaded");
  if (loadedEntries.size < picks.filter((pick) => pick.entry !== undefined).length)
    states.push("two loads of one available skill");
  if (!isIncreasing(firstLoadOrder)) states.push("loaded in another order than discovered");
  if (!isNonDecreasing(notLoaded.map(scopeRank)))
    states.push("not-loaded skills discovered out of scope order");
  if (
    notLoaded.length > 0 &&
    SCOPE_ORDER.some(
      (scope) =>
        plan.available.some((entry) => entry.skill.scope === scope) &&
        notLoaded.every((entry) => entry.skill.scope !== scope)
    )
  )
    states.push("a scope whose skills are all loaded");
  return states;
}

// ---------------------------------------------------------------------------------------------
// Constructed histories: each enters the states it names. The fixed skills come first, so the
// first-drawn rule of `resolve` keeps them; the base adds skills and loads after them.
// ---------------------------------------------------------------------------------------------

const available = (
  name: number,
  scope: number,
  plugin = 0,
  qualified = false
): AvailableHistory => ({ name, plugin, qualified, scope, displayName: false, advertise: 0 });
const load = (name: number, plugin = 0, slash = false): LoadHistory => ({
  name,
  plugin,
  slash,
  scope: 0,
});
/** The fixed skills, then the base's, within the arbitrary's bound. */
const withBase = <T>(fixed: readonly T[], base: readonly T[]): T[] =>
  [...fixed, ...base].slice(0, MAX_SKILLS);

const CONSTRUCTED: readonly {
  name: string;
  enters: readonly SectionsState[];
  build: (base: SectionsHistory) => SectionsHistory;
}[] = [
  {
    name: "nothing loaded",
    enters: ["no skill loaded"],
    build: (base) => ({ available: withBase([available(0, 1)], base.available), loads: [] }),
  },
  {
    // A read of `pstack:tdd` whose plugin won the bare name, then of `init`: Loaded [tdd, init].
    name: "a qualified read of a winning plugin skill",
    enters: ["a qualified read folded onto its bare-name winner"],
    build: (base) => ({
      available: withBase([available(1, 0), available(0, 1, 1)], base.available),
      loads: withBase([load(0, 1), load(1)], base.loads),
    }),
  },
  {
    // The bare and the qualified read of one winner share one row and one badge count.
    name: "a bare and a qualified read of one winner",
    enters: [
      "a qualified read folded onto its bare-name winner",
      "two loads of one available skill",
    ],
    build: (base) => ({
      available: withBase([available(0, 1, 1)], base.available),
      loads: withBase([load(0, 1), load(0)], base.loads),
    }),
  },
  {
    // A project `tdd` shadows kit's, which is listed and read as `kit:tdd`.
    name: "a shadowed plugin skill read by its qualified name",
    enters: ["a shadowed plugin skill loaded by its qualified name"],
    build: (base) => ({
      available: withBase([available(0, 0), available(0, 1, 2, true)], base.available),
      loads: withBase([load(0, 2)], base.loads),
    }),
  },
  {
    // A plugin named `undefined` whose skill is gone: its read selects no skill, not the bare
    // `tdd` of another source.
    name: "a read of a plugin skill no longer listed",
    enters: ["a loaded skill missing from the available list"],
    build: (base) => ({
      available: withBase(
        [available(0, 0)],
        base.available.filter((entry) => !(entry.name === 0 && entry.plugin === 3))
      ),
      loads: withBase([load(0, 3)], base.loads),
    }),
  },
  {
    name: "a loaded skill no longer available",
    enters: ["a loaded skill missing from the available list"],
    build: (base) => ({
      available: base.available.filter((entry) => entry.name !== 4),
      loads: withBase([load(4)], base.loads),
    }),
  },
  {
    name: "a slash command of an available skill",
    enters: ["a slash-command load of an available skill"],
    build: (base) => ({
      available: withBase([available(1, 2)], base.available),
      loads: withBase([load(1, 0, true)], base.loads),
    }),
  },
  {
    // Every listed skill loaded, a qualified one by its qualified name.
    name: "every available skill loaded",
    enters: ["every available skill loaded"],
    build: (base) => {
      const listed = resolve({ available: base.available, loads: [] }).available;
      if (listed.length === 0) return { available: [available(0, 0)], loads: [load(0)] };
      return {
        available: base.available,
        loads: listed.map((entry) => load(entry.name, entry.qualified ? entry.plugin : 0)),
      };
    },
  },
  {
    name: "loaded in reverse discovery order",
    enters: ["loaded in another order than discovered"],
    build: (base) => ({
      available: withBase([available(0, 0), available(1, 1), available(2, 2)], base.available),
      loads: withBase([load(2), load(0), load(1)], base.loads),
    }),
  },
  {
    // Discovered Built-in, Global, Project, Project: shown Project, Project, Global, Built-in.
    name: "scopes discovered out of order",
    enters: ["not-loaded skills discovered out of scope order"],
    build: (base) => ({
      available: withBase(
        [available(2, 2), available(3, 1), available(1, 0), available(4, 0)],
        base.available
      ),
      loads: base.loads.filter((entry) => entry.name === 0),
    }),
  },
  {
    // The only project skill is loaded, so the list holds no Project section.
    name: "a scope emptied by its loads",
    enters: ["a scope whose skills are all loaded"],
    build: (base) => ({
      available: [available(0, 0), available(1, 1), available(2, 1)],
      loads: withBase(
        [load(0)],
        base.loads.filter((entry) => entry.name === 0)
      ),
    }),
  },
];

function sectionsHistories(states: readonly SectionsState[]): GeneratedHistories<SectionsHistory> {
  return {
    arbitrary: historyArb,
    runs: 100,
    fixedSeeds: [1],
    states,
    measured: STATES.filter((state) => !states.includes(state)),
    constructed: CONSTRUCTED.flatMap((history) => {
      const enters = history.enters.filter((state) => states.includes(state));
      return enters.length === 0 ? [] : [{ ...history, enters }];
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// The driver and the observations.
// ---------------------------------------------------------------------------------------------

/** The driver's record of one call: its result, or the error it threw. */
type Outcome<T> = { returned: T } | { threw: string };
const thrown = (error: unknown): { threw: string } => ({
  threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
});

/** Copies of the plan's descriptors go in, so production cannot change what the model reads. */
function drive(plan: SectionsPlan, observe: (checkpoint: string, value: unknown) => void): void {
  let sections: SkillPopoverSection[];
  try {
    sections = getSkillPopoverSections(
      structuredClone(plan.loads.map((entry) => entry.skill)),
      structuredClone(plan.available.map((entry) => entry.skill))
    );
  } catch (error) {
    observe("sections", thrown(error));
    return;
  }
  observe("sections", { returned: sections });
  try {
    observe("badge", { returned: loadedSkillCount(sections) });
  } catch (error) {
    observe("badge", thrown(error));
  }
}

function observed<T>(
  observations: readonly Observation[],
  checkpoint: string,
  law: string
): { value: T } | { failed: Verdict } {
  const outcome = observations.find((observation) => observation.checkpoint === checkpoint)
    ?.value as Outcome<T> | undefined;
  if (outcome === undefined)
    return { failed: violation(checkpoint, `the driver recorded no ${checkpoint}`, law) };
  if ("threw" in outcome)
    return { failed: violation(checkpoint, `production threw ${outcome.threw}`, law) };
  return { value: outcome.returned };
}

const sortedNames = (skills: readonly InvocableSkill[]): string[] =>
  skills.map((skill) => skill.name).sort((a, b) => a.localeCompare(b));

/** A trace whose sections are `f` of the recorded ones. */
const mapSections =
  (f: (sections: SkillPopoverSection[], plan: SectionsPlan) => SkillPopoverSection[]) =>
  (trace: readonly Observation[], plan: SectionsPlan): Observation[] =>
    trace.map((observation) =>
      observation.checkpoint === "sections"
        ? {
            checkpoint: "sections",
            value: {
              returned: f(
                structuredClone(
                  (observation.value as { returned: SkillPopoverSection[] }).returned
                ),
                plan
              ),
            },
          }
        : observation
    );

// ---------------------------------------------------------------------------------------------
// "loaded first"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "skill-popover-loaded-first",
  owns: ["src/browser/components/SkillIndicator/skillPopoverSections.ts"],
  law: {
    statement:
      "For every loaded/available skill pair, every loaded skill name after the fold has exactly one row in the first section, before every not-loaded skill, and the badge counts those rows; with nothing loaded there is no Loaded section and the badge is 0.",
    authority: `${DECISION}. ${FOLD_DOC}. ${LOADED_DOC}.`,
    limits:
      "Judged on the returned sections and loadedSkillCount; the badge's rendering and its error count (invalid skills, unavailable sources, load errors) are the component's.",
  },
  histories: sectionsHistories(STATES),
  resolve,
  reached,
  model,
  driver: drive,
  check: (_plan, observations, expected) => {
    const law = "loaded first";
    const sections = observed<SkillPopoverSection[]>(observations, "sections", law);
    if ("failed" in sections) return sections.failed;
    const badge = observed<number>(observations, "badge", law);
    if ("failed" in badge) return badge.failed;
    if (expected.loaded.length === 0) {
      if (sections.value.some((section) => section.key === "loaded"))
        return violation("sections", "a Loaded section with nothing loaded", law);
      return (
        differs("badge", law, badge.value, 0, "the badge counts skills with none loaded") ?? pass
      );
    }
    const first = sections.value[0];
    if (first?.key !== "loaded")
      return violation("sections", "the first section is not the Loaded section", law);
    return (
      differs(
        "sections",
        law,
        sortedNames(first.skills),
        sortedNames(expected.loaded),
        "the Loaded section does not hold each loaded skill once"
      ) ??
      differs(
        "badge",
        law,
        badge.value,
        expected.loaded.length,
        "the badge does not count the Loaded rows"
      ) ??
      pass
    );
  },
  calibrations: [
    {
      // Counting loaded names before the fold counts `pstack:tdd` and `tdd` twice.
      name: "a folded read counted twice in the badge",
      law: "loaded first",
      history: { constructed: "a bare and a qualified read of one winner" },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "badge"
            ? { checkpoint: "badge", value: { returned: plan.loads.length } }
            : observation
        ),
    },
    {
      // Today's list: the loaded skill stays in its scope section.
      name: "a loaded skill left in its scope section",
      law: "loaded first",
      history: { constructed: "a slash command of an available skill" },
      corrupt: mapSections((sections) => [
        ...sections.slice(1),
        { key: sections[0].skills[0].scope, skills: sections[0].skills },
      ]),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "nothing lost or duplicated"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "skill-popover-nothing-lost-or-duplicated",
  owns: ["src/browser/components/SkillIndicator/skillPopoverSections.ts"],
  law: {
    statement:
      "For every loaded/available skill pair, every available skill appears exactly once across the popover's sections.",
    authority: `${DECISION}: a loaded skill moves to the top, it is not shown twice.`,
    limits: "A loaded skill that is no longer available is judged by the loaded laws.",
  },
  histories: sectionsHistories(STATES),
  resolve,
  reached,
  model,
  driver: drive,
  check: (_plan, observations, expected) => {
    const law = "nothing lost or duplicated";
    const sections = observed<SkillPopoverSection[]>(observations, "sections", law);
    if ("failed" in sections) return sections.failed;
    const shown = sections.value.flatMap((section) => section.skills.map((skill) => skill.name));
    const count = (name: string) => shown.filter((other) => other === name).length;
    return (
      differs(
        "sections",
        law,
        expected.availableNames.map((name) => [name, count(name)]),
        expected.availableNames.map((name) => [name, 1]),
        "an available skill is missing or shown twice"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "the Loaded section shown twice",
      law: "nothing lost or duplicated",
      history: { constructed: "a slash command of an available skill" },
      corrupt: mapSections((sections) => [...sections, sections[0]]),
    },
    {
      name: "the last not-loaded skill dropped",
      law: "nothing lost or duplicated",
      history: { constructed: "scopes discovered out of order" },
      corrupt: mapSections((sections) => [
        ...sections.slice(0, -1),
        {
          ...sections[sections.length - 1],
          skills: sections[sections.length - 1].skills.slice(0, -1),
        },
      ]),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "unloaded keep scope order"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "skill-popover-unloaded-keep-scope-order",
  owns: ["src/browser/components/SkillIndicator/skillPopoverSections.ts"],
  law: {
    statement:
      "For every loaded/available skill pair, the not-loaded skills sit in Project, Global and Built-in sections, in that order, each in discovery order, and no section is empty.",
    authority: `${DECISION}. ${SCOPE_DOC}.`,
    limits:
      "Discovery order is the order of availableSkills; how discovery orders skills is not judged.",
  },
  histories: sectionsHistories(STATES),
  resolve,
  reached,
  model,
  driver: drive,
  check: (_plan, observations, expected) => {
    const law = "unloaded keep scope order";
    const sections = observed<SkillPopoverSection[]>(observations, "sections", law);
    if ("failed" in sections) return sections.failed;
    return (
      differs(
        "sections",
        law,
        sections.value.filter((section) => section.key !== "loaded"),
        expected.scopes,
        "the not-loaded skills are not grouped by scope in discovery order"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "scope sections in reverse order",
      law: "unloaded keep scope order",
      history: { constructed: "scopes discovered out of order" },
      corrupt: mapSections((sections) => [...sections].reverse()),
    },
    {
      name: "an empty Project section kept",
      law: "unloaded keep scope order",
      history: { constructed: "a scope emptied by its loads" },
      corrupt: mapSections((sections) => [
        sections[0],
        { key: "project", skills: [] },
        ...sections.slice(1),
      ]),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "loaded in first-load order"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "skill-popover-loaded-in-first-load-order",
  owns: ["src/browser/components/SkillIndicator/skillPopoverSections.ts"],
  law: {
    statement:
      "For every loaded/available skill pair, the Loaded rows come in first-load order, and a row shows the available skill's descriptor when a loaded name selects one, else the loaded skill's own.",
    authority: `${DECISION}. ${FOLD_DOC}. ${LOADED_DOC}.`,
    limits: "First-load order is the order of loadedSkills, which the aggregator keeps.",
  },
  histories: sectionsHistories(STATES),
  resolve,
  reached,
  model,
  driver: drive,
  check: (_plan, observations, expected) => {
    const law = "loaded in first-load order";
    const sections = observed<SkillPopoverSection[]>(observations, "sections", law);
    if ("failed" in sections) return sections.failed;
    if (expected.loaded.length === 0) return pass;
    const first = sections.value[0];
    return (
      differs(
        "sections",
        law,
        first?.key === "loaded" ? first.skills : [],
        expected.loaded,
        "the Loaded rows are out of first-load order or show the wrong descriptor"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "Loaded rows in discovery order",
      law: "loaded in first-load order",
      history: { constructed: "loaded in reverse discovery order" },
      corrupt: mapSections((sections, plan) => {
        const discovered = (skill: InvocableSkill) =>
          plan.available.findIndex((entry) => entry.skill.name === skill.name);
        return [
          {
            key: "loaded",
            skills: [...sections[0].skills].sort((a, b) => discovered(a) - discovered(b)),
          },
          ...sections.slice(1),
        ];
      }),
    },
    {
      name: "a slash command's placeholder description shown",
      law: "loaded in first-load order",
      history: { constructed: "a slash command of an available skill" },
      corrupt: mapSections((sections, plan) => [
        { key: "loaded", skills: [plan.loads[0].skill, ...sections[0].skills.slice(1)] },
        ...sections.slice(1),
      ]),
    },
  ],
});
