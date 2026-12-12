import { describe, expect, test } from "bun:test";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import { collectHeadlessExperiments } from "./headlessExperiments";

describe("collectHeadlessExperiments", () => {
  // Windows has no `xum tool` bridge: `-e bash-only` there used to run the flat toolset silently.
  test("refuses an experiment the platform cannot run, and accepts it where it can", () => {
    expect(() => collectHeadlessExperiments("bash-only", [], "win32")).toThrow();
    expect(collectHeadlessExperiments("bash-only", [], "linux")).toEqual([
      EXPERIMENT_IDS.BASH_ONLY,
    ]);
  });
});
