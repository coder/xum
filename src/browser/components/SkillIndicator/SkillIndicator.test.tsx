import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import postcss from "postcss";
import { MOBILE_TOUCH_TARGET_PX } from "@/constants/layout";
import { installDom } from "../../../../tests/ui/dom";
import { TooltipProvider } from "@/browser/components/Tooltip/Tooltip";
import type { LoadedSkill } from "@/browser/utils/messages/StreamingMessageAggregator";
import { SkillIndicator } from "./SkillIndicator";

const GLOBALS_CSS = path.join(import.meta.dirname, "../../styles/globals.css");

describe("SkillIndicator while skills load (#6221)", () => {
  let cleanupDom: (() => void) | null = null;
  beforeEach(() => {
    cleanupDom = installDom();
  });
  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
  });

  const renderIndicator = (loading: boolean) =>
    render(
      <TooltipProvider>
        <div data-testid="slot">
          <SkillIndicator loadedSkills={[]} availableSkills={[]} loading={loading} />
        </div>
      </TooltipProvider>
    );

  test("keeps its slot while the list is unknown, so the header does not shift when it loads", () => {
    const view = renderIndicator(true);
    const slot = view.getByTestId("slot");
    // Nothing to read or press yet: an inert, hidden box of the button's size.
    expect(view.queryByRole("button")).toBeNull();
    expect(slot.children).toHaveLength(1);
    const placeholder = slot.children[0];
    expect(placeholder.getAttribute("aria-hidden")).toBe("true");
    expect(placeholder.className).toContain("h-6");
    expect(placeholder.className).toContain("w-6");
    // An empty box read as a gap in the header, so the slot shows the icon.
    expect(placeholder.querySelector("svg")).not.toBeNull();
  });

  test("gets the same phone touch-target minimum as the loaded button (#6841)", async () => {
    // happy-dom cannot match a coarse-pointer media query, so read the phone rules from
    // globals.css and ask which ones raise the placeholder and the loaded button to the 44px
    // floor. A placeholder narrower than the button moved every header icon after it on load.
    const css = postcss.parse(await fs.promises.readFile(GLOBALS_CSS, "utf8"));
    const floorSelectors: string[] = [];
    css.walkAtRules("media", (media) => {
      if (!/max-width:\s*768px\).*\(pointer:\s*coarse/.test(media.params)) return;
      media.walkRules((rule) => {
        let raisesWidth = false;
        rule.walkDecls("min-width", (decl) => {
          raisesWidth ||= decl.value === `${MOBILE_TOUCH_TARGET_PX}px`;
        });
        if (raisesWidth) floorSelectors.push(rule.selector);
      });
    });
    expect(floorSelectors.length).toBeGreaterThan(0);
    const raisedBy = (el: Element) => floorSelectors.filter((s) => el.matches(s));

    const placeholder = renderIndicator(true).getByTestId("slot").children[0];
    const placeholderRules = raisedBy(placeholder);
    cleanup();
    const loaded = render(
      <TooltipProvider>
        <SkillIndicator
          loadedSkills={[]}
          availableSkills={[{ name: "tdd", description: "tdd", scope: "global" }]}
        />
      </TooltipProvider>
    ).getByRole("button");
    const buttonRules = raisedBy(loaded);

    expect(buttonRules.length).toBeGreaterThan(0);
    expect(placeholderRules).toEqual(buttonRules);
  });

  test("renders nothing once the list is known to be empty", () => {
    const view = renderIndicator(false);
    expect(view.getByTestId("slot").children).toHaveLength(0);
  });
});

describe("SkillIndicator plugin skill names", () => {
  let cleanupDom: (() => void) | null = null;
  beforeEach(() => {
    cleanupDom = installDom();
  });
  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
  });

  test("counts a qualified read of a winning plugin skill as that listed skill", () => {
    const tdd = { name: "tdd", description: "pstack tdd", scope: "global" as const };
    const view = render(
      <TooltipProvider>
        <SkillIndicator
          loadedSkills={[{ ...tdd, name: "pstack:tdd" }, tdd]}
          availableSkills={[{ ...tdd, pluginName: "pstack" }]}
        />
      </TooltipProvider>
    );
    expect(view.getByRole("button").getAttribute("aria-label")).toContain("1 of 1 skill loaded");
  });
});

describe("SkillIndicator loaded skills", () => {
  let cleanupDom: (() => void) | null = null;
  beforeEach(() => {
    cleanupDom = installDom();
  });
  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
  });

  const init = { name: "init", description: "Bootstrap AGENTS.md", scope: "project" as const };
  const tdd = {
    name: "tdd",
    description: "Test first",
    scope: "global" as const,
    pluginName: "pstack",
  };
  const review = { name: "review", description: "Review the diff", scope: "global" as const };
  const deploy = { name: "deploy", description: "Ship it", scope: "built-in" as const };
  const headings = ["Loaded skills", "Project skills", "Global skills", "Built-in skills"];
  const descriptions = [init, tdd, review, deploy].map((skill) => skill.description);

  async function openPopover(loadedSkills: LoadedSkill[]) {
    const view = render(
      <TooltipProvider>
        <SkillIndicator loadedSkills={loadedSkills} availableSkills={[init, tdd, review, deploy]} />
      </TooltipProvider>
    );
    // Radix positions the content asynchronously; settle it inside act.
    await act(async () => {
      fireEvent.click(view.getByRole("button"));
      await Promise.resolve();
    });
    return view;
  }

  /** Opens the popover and returns the given texts in the order the popover shows them. */
  async function shownOrder(loadedSkills: LoadedSkill[], markers: string[]): Promise<string[]> {
    await openPopover(loadedSkills);
    const text = document.body.textContent ?? "";
    return markers
      .filter((marker) => text.includes(marker))
      .sort((a, b) => text.indexOf(a) - text.indexOf(b));
  }

  test("lists the loaded skills first, in the order they were loaded", async () => {
    const order = await shownOrder(
      [deploy, { ...tdd, name: "pstack:tdd" }],
      [...headings, ...descriptions]
    );
    expect(order).toEqual([
      "Loaded skills",
      "Ship it",
      "Test first",
      "Project skills",
      "Bootstrap AGENTS.md",
      "Global skills",
      "Review the diff",
    ]);
  });

  test("moves a loaded skill out of its scope section and names its source", async () => {
    const view = await openPopover([{ ...review, description: "(loaded via /review)" }, tdd]);
    const body = within(document.body);
    // Shown once, with its own description rather than the slash command's placeholder.
    expect(body.getAllByText("Review the diff")).toHaveLength(1);
    expect(body.queryByText("(loaded via /review)")).toBeNull();
    // Both global skills left, so the list holds no Global section.
    expect(body.queryByText("Global skills")).toBeNull();
    expect(body.getByText("global · pstack")).toBeTruthy();
    expect(view.getByRole("button").getAttribute("aria-label")).toContain("2 of 4 skills loaded");
  });
});

describe("SkillIndicator skill warnings", () => {
  let cleanupDom: (() => void) | null = null;
  beforeEach(() => {
    cleanupDom = installDom();
  });
  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
  });

  test("announces warnings without turning the badge into an error count", () => {
    const skill = {
      name: "poteto-mode",
      displayName: "Poteto Mode",
      description: "Router",
      scope: "global" as const,
    };
    const view = render(
      <TooltipProvider>
        <SkillIndicator
          loadedSkills={[skill]}
          availableSkills={[skill]}
          skillWarnings={[
            {
              directoryName: "poteto-mode",
              scope: "global",
              displayPath: "/skills/poteto-mode/SKILL.md",
              message: "display name",
            },
          ]}
        />
      </TooltipProvider>
    );
    const button = view.getByRole("button");
    expect(button.getAttribute("aria-label")).toBe("1 of 1 skill loaded, 1 warning");
    // The badge keeps showing the loaded count in its normal (non-danger) style.
    const badge = button.querySelector("span > span");
    expect(badge?.textContent).toBe("1");
    expect(badge?.className).not.toContain("bg-danger");
  });
});
