// Bootstrap Happy DOM before react-dom evaluates.
import "../../../../../tests/ui/dom";

import { afterEach, beforeEach, describe, expect, test, afterAll, mock } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { installDom } from "../../../../../tests/ui/dom";
import type { APIClient } from "@/browser/contexts/API";
import {
  createConnectionHarness,
  GAP_MODES,
  type ConnectionHarness,
} from "@/browser/contexts/connection.testHarness";
import type { TestApiOverrides } from "@/browser/testUtils";
import type { ServerAuthSession, ApiServerStatus } from "@/common/orpc/types";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import * as ActualExperimentsModule from "@/browser/hooks/useExperiments";
import { ServerAccessSection } from "./ServerAccessSection";

// Snapshot values, not Bun's live module namespaces, before installing overrides.
const actualExperimentsModule = { ...ActualExperimentsModule };
let experimentValues: Record<string, boolean> = {};
void mock.module("@/browser/hooks/useExperiments", () => ({
  ...actualExperimentsModule,
  useExperimentValue: (experimentId: string) => experimentValues[experimentId] ?? false,
}));

function session(id: string, label: string): ServerAuthSession {
  return { id, label, createdAtMs: 1, lastUsedAtMs: 1, isCurrent: false };
}

let harness: ConnectionHarness;
/** The sessions the next server lists, or a promise of them. */
let serverSessions: ServerAuthSession[] | Promise<ServerAuthSession[]>;

// The session list must stay on screen while offline and while the new client reloads it:
// "Loading sessions..." only replaces an empty list.
describe.each([...GAP_MODES])("ServerAccessSection across a reconnect (%s)", (mode) => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    cleanupDom = installDom();
    serverSessions = [session("s1", "Laptop")];
    harness = createConnectionHarness(mode, (): TestApiOverrides<APIClient> => {
      const sessions = serverSessions;
      return { serverAuth: { listSessions: () => Promise.resolve(sessions) } };
    });
  });

  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
  });

  test("keeps the listed sessions until the reload answers", async () => {
    const view = render(
      <harness.Wrapper>
        <ServerAccessSection />
      </harness.Wrapper>
    );
    await view.findByText("Laptop");

    let answer: ((sessions: ServerAuthSession[]) => void) | null = null;
    serverSessions = new Promise((resolve) => (answer = resolve));
    await harness.drop();
    expect(view.queryByText("Laptop")).not.toBeNull();
    harness.reconnect();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(view.queryByText("Laptop")).not.toBeNull();
    expect(view.queryByText("Loading sessions...")).toBeNull();

    act(() => answer?.([session("s2", "Phone")]));
    await view.findByText("Phone");
    await waitFor(() => expect(view.queryByText("Laptop") === null).toBe(true));
  });

  // A revoke offline cannot reach the server: the kept rows must not offer it.
  test("disables the session actions while offline", async () => {
    const view = render(
      <harness.Wrapper>
        <ServerAccessSection />
      </harness.Wrapper>
    );
    const revoke = (await view.findByRole("button", { name: "Revoke" })) as HTMLButtonElement;
    const refresh = view.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
    expect(revoke.disabled).toBe(false);

    await harness.drop();
    expect(view.queryByText("Laptop")).not.toBeNull();
    expect(revoke.disabled).toBe(true);
    expect(refresh.disabled).toBe(true);

    harness.reconnect();
    await waitFor(() => expect(revoke.disabled).toBe(false));
  });
});

// A server cancel on a live socket is a plain AbortError. It is a real failure: no reconnect
// comes to reload, so swallowing it would leave the section stuck on stale or no sessions.
describe("ServerAccessSection on a server cancel", () => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    cleanupDom = installDom();
  });

  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
  });

  test("reports the cancel while connected", async () => {
    harness = createConnectionHarness(
      "kept-gap",
      (): TestApiOverrides<APIClient> => ({
        serverAuth: {
          listSessions: () => Promise.reject(new DOMException("Request cancelled", "AbortError")),
        },
      })
    );
    const view = render(
      <harness.Wrapper>
        <ServerAccessSection />
      </harness.Wrapper>
    );

    await view.findByText("Request cancelled");
    expect(view.queryByText("Loading sessions...")).toBeNull();
  });
});

const RUNNING_STATUS: ApiServerStatus = {
  running: true,
  baseUrl: "http://127.0.0.1:8462",
  bindHost: "0.0.0.0",
  port: 8462,
  networkBaseUrls: ["http://192.168.1.42:8462", "http://devbox.tail4e2c.ts.net:8462"],
  tailscaleBindHosts: [],
  token: "pair-token-value",
  configuredBindHost: "0.0.0.0",
  configuredPort: 8462,
  configuredServeWebUi: false,
};

afterAll(() => {
  void mock.module("@/browser/hooks/useExperiments", () => actualExperimentsModule);
});

describe("Server Access pairing", () => {
  let cleanupDom: () => void;
  beforeEach(() => {
    cleanupDom = installDom();
  });
  afterEach(() => {
    cleanup();
    cleanupDom();
    experimentValues = {};
  });

  const loopback = { ...RUNNING_STATUS, networkBaseUrls: [], bindHost: "127.0.0.1" };

  function show(status: ApiServerStatus, lan = false) {
    experimentValues = { [EXPERIMENT_IDS.CONFIGURABLE_BIND_URL]: lan };
    const read = mock(() => Promise.resolve(status));
    harness = createConnectionHarness(
      "kept-gap",
      (): TestApiOverrides<APIClient> => ({
        serverAuth: { listSessions: () => Promise.resolve([]) },
        server: {
          getApiServerStatus: read,
          setApiServerSettings: () => Promise.resolve(RUNNING_STATUS),
        },
      })
    );
    const view = render(
      <harness.Wrapper>
        <ServerAccessSection />
      </harness.Wrapper>
    );
    return { view, read };
  }

  test("shows a code only on request, hides it on disconnect, and requires a new reveal", async () => {
    const { view } = show(RUNNING_STATUS);
    const button = await view.findByRole("button", { name: "Show pairing code" });
    expect(view.container.textContent).not.toContain(RUNNING_STATUS.token!);
    expect(view.queryByRole("img", { name: "Pairing QR code" })).toBeNull();
    fireEvent.click(button);
    await view.findByRole("img", { name: "Pairing QR code" });
    await harness.drop();
    expect(view.queryByRole("img", { name: "Pairing QR code" })).toBeNull();
    harness.reconnect();
    await view.findByRole("button", { name: "Show pairing code" });
    expect(view.queryByRole("img", { name: "Pairing QR code" })).toBeNull();
  });

  test.each([
    [loopback, /only listens on localhost/i],
    [{ ...RUNNING_STATUS, running: false }, /not running/i],
    [{ ...RUNNING_STATUS, token: null }, /without an auth token/i],
    [{ ...RUNNING_STATUS, token: "" }, /without an auth token/i],
  ] as const)("does not offer an unusable code: %p", async (status, notice) => {
    const { view } = show(status);
    await view.findByText(notice);
    expect(view.queryByRole("button", { name: "Show pairing code" })).toBeNull();
  });

  test("applying LAN settings offers the newly reachable address without another read", async () => {
    const { view, read } = show(loopback, true);
    await view.findByText(/only listens on localhost/i);
    fireEvent.click(view.getByRole("button", { name: "Apply" }));
    await view.findByRole("button", { name: "Show pairing code" });
    const panel = within(
      view.container.querySelector<HTMLElement>('[data-setting-id="pair-device"]')!
    );
    expect(panel.getByRole("combobox").textContent).toContain("192.168.1.42");
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("LAN refresh removes a revealed code when the network binding disappears", async () => {
    const { view, read } = show(RUNNING_STATUS, true);
    fireEvent.click(await view.findByRole("button", { name: "Show pairing code" }));
    await view.findByRole("img", { name: "Pairing QR code" });
    read.mockResolvedValue(loopback);
    const lan = within(view.container.querySelector<HTMLElement>('[data-setting-id="lan-bind"]')!);
    fireEvent.click(lan.getByRole("button", { name: "Refresh" }));
    await view.findByText(/only listens on localhost/i);
    expect(view.queryByRole("img", { name: "Pairing QR code" })).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });
});
