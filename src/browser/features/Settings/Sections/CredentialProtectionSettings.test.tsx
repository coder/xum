// Bootstrap Happy DOM before react-dom evaluates.
import "../../../../../tests/ui/dom";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { installDom } from "../../../../../tests/ui/dom";
import type { APIClient } from "@/browser/contexts/API";
import {
  createConnectionHarness,
  GAP_MODES,
  type ConnectionHarness,
} from "@/browser/contexts/connection.testHarness";
import type { CredentialStatus } from "@/common/orpc/schemas/credentials";
import type { Result } from "@/common/types/result";
import type { TestApiOverrides } from "@/browser/testUtils";
import { CredentialProtectionSettings } from "./CredentialProtectionSettings";

const PROTECTED: CredentialStatus = {
  platform: "macos",
  storage: "protected",
  protection: { state: "protected" },
  kept: [],
  leftovers: [],
};
let harness: ConnectionHarness;
let cleanupDom: (() => void) | null = null;
let answer: Result<CredentialStatus, string>;

function show(status: CredentialStatus) {
  harness = createConnectionHarness(
    GAP_MODES[0],
    (): TestApiOverrides<APIClient> => ({
      credentials: {
        status: () => Promise.resolve(status),
        setStorage: () => Promise.resolve(answer),
      },
    })
  );
  return render(
    <harness.Wrapper>
      <CredentialProtectionSettings />
    </harness.Wrapper>
  );
}

beforeEach(() => {
  cleanupDom = installDom();
});
afterEach(() => {
  cleanup();
  cleanupDom?.();
  cleanupDom = null;
});

test("a refused confirmation keeps the switch on and shows the reason", async () => {
  answer = { success: false, error: "the request was not confirmed on this Mac" };
  const view = show(PROTECTED);
  const toggle = await waitFor(() => view.getByRole("switch"));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  act(() => toggle.click());
  await waitFor(() => expect(view.queryByText(answer.success ? "" : answer.error)).not.toBeNull());
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

test("the switch is locked where the keychain does not work, and usable after an opt-out", async () => {
  const unavailable = show({
    ...PROTECTED,
    protection: { state: "unprotected", reason: "no helper" },
  });
  const locked = (await waitFor(() => unavailable.getByRole("switch"))) as HTMLButtonElement;
  expect(locked.disabled).toBe(true);
  expect(unavailable.container.textContent).toContain("no helper");
  cleanup();

  const optedOut = show({
    ...PROTECTED,
    storage: "file",
    protection: { state: "unprotected", reason: "off" },
  });
  const usable = (await waitFor(() => optedOut.getByRole("switch"))) as HTMLButtonElement;
  expect(usable.disabled).toBe(false);
});

test("lists what is still in files", async () => {
  const view = show({
    ...PROTECTED,
    kept: [{ provider: "bedrock", field: "bearerToken", reason: "unknown server" }],
    leftovers: ["providers.jsonc.bak"],
  });
  await waitFor(() => expect(view.queryByText("providers.jsonc.bak")).not.toBeNull());
  expect(view.container.textContent).toContain("bedrock (bearerToken): unknown server");
});
