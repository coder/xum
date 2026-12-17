// Bootstrap Happy DOM before react-dom evaluates.
import "../../../../../tests/ui/dom";

import { afterEach, beforeEach, describe, expect, test, afterAll, mock } from "bun:test";
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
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

// Snapshot values, not Bun's live module namespaces, before installing overrides (mirrors
// ExperimentsSection.test.tsx; restored in the LAN sync describe's afterAll).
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

// The pair panel mirrors the server status the way LAN / VPN access does: not running and
// no-token states are plain notices, and offline shows the connect prompt.
describe("ServerAccessSection pair device", () => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    cleanupDom = installDom();
  });

  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
  });

  function renderWithServerStatus(status: ApiServerStatus) {
    harness = createConnectionHarness("kept-gap", (): TestApiOverrides<APIClient> => {
      const sessions = serverSessions;
      return {
        serverAuth: { listSessions: () => Promise.resolve(sessions) },
        server: { getApiServerStatus: () => Promise.resolve(status) },
      };
    });
    return render(
      <harness.Wrapper>
        <ServerAccessSection />
      </harness.Wrapper>
    );
  }

  test("defaults the QR address to a network address and hides the token until revealed", async () => {
    const view = renderWithServerStatus(RUNNING_STATUS);

    // The default address is the LAN one, not the loopback base URL, and the token is masked.
    const masked = await view.findByText(/token=\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022/);
    expect(masked.textContent).toContain("192.168.1.42");
    expect(view.queryByText("pair-token-value")).toBeNull();
    expect(view.queryByRole("img", { name: "Pairing QR code" })).toBeNull();

    await view.findByRole("button", { name: "Show pairing code" }).then((reveal) => {
      reveal.click();
    });

    // Revealed: the QR carries the URL-encoded link for the selected address.
    const qr = await view.findByRole("img", { name: "Pairing QR code" });
    expect(qr).not.toBeNull();
    await view.findByText("http://192.168.1.42:8462/?token=pair-token-value");
  });

  test("warns when only a loopback address is available", async () => {
    const view = renderWithServerStatus({
      ...RUNNING_STATUS,
      networkBaseUrls: [],
      bindHost: "127.0.0.1",
    });

    await view.findByText(/only listens on localhost/);
    await view.findByText(/Expose API server on LAN\/VPN/);
  });

  test("reports a not-running server without offering the QR", async () => {
    const view = renderWithServerStatus({
      ...RUNNING_STATUS,
      running: false,
      baseUrl: null,
      token: null,
    });

    await view.findByText("Server is not running.");
    expect(view.queryByText(/Pair device/)).not.toBeNull();
    expect(view.queryByRole("button", { name: "Show pairing code" })).toBeNull();
  });

  test("reports a server without a token", async () => {
    const view = renderWithServerStatus({ ...RUNNING_STATUS, token: null });

    await view.findByText(/runs without an auth token/);
    expect(view.queryByRole("button", { name: "Show pairing code" })).toBeNull();
  });
}); // The pairing panel shares one status load with the LAN / VPN panel: its Apply restarts the
// server (which mints a new token) and its Refresh answers after a bind change, so the QR must
// follow without its own reload button.
describe("ServerAccessSection pair device follows LAN / VPN status changes", () => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    cleanupDom = installDom();
    experimentValues = { [EXPERIMENT_IDS.CONFIGURABLE_BIND_URL]: true };
    serverSessions = [session("s1", "Laptop")];
  });

  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
    mock.restore();
  });

  afterAll(() => {
    void mock.module("@/browser/hooks/useExperiments", () => actualExperimentsModule);
  });

  const LOOPBACK_ONLY: ApiServerStatus = {
    ...RUNNING_STATUS,
    networkBaseUrls: [],
    bindHost: "127.0.0.1",
  };
  const LAN_EXPOSED: ApiServerStatus = {
    ...RUNNING_STATUS,
    token: "pair-token-applied",
  };

  function renderWithLanPanel(statuses: ApiServerStatus[]) {
    let statusCall = 0;
    harness = createConnectionHarness("kept-gap", (): TestApiOverrides<APIClient> => {
      const sessions = serverSessions;
      return {
        serverAuth: { listSessions: () => Promise.resolve(sessions) },
        server: {
          getApiServerStatus: () =>
            Promise.resolve(statuses[Math.min(statusCall++, statuses.length - 1)]),
          setApiServerSettings: () => Promise.resolve(LAN_EXPOSED),
        },
      };
    });
    return render(
      <harness.Wrapper>
        <ServerAccessSection />
      </harness.Wrapper>
    );
  }

  test("Apply refreshes the pair panel: the loopback warning clears and the token rotates", async () => {
    const view = renderWithLanPanel([LOOPBACK_ONLY]);

    // Before Apply the server is loopback-only: the QR defaults to the base URL.
    const before = await view.findByText(/token=\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022/);
    expect(before.textContent).toContain("127.0.0.1");
    expect(view.queryByText(/only listens on localhost/)).not.toBeNull();

    const apply = await view.findByRole("button", { name: "Apply" });
    await act(async () => {
      apply.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Apply pushed the returned status: the phone can now reach the server, and the QR carries
    // the new token once revealed. The chosen address survives (the loopback URL still exists).
    await waitFor(() => expect(view.queryByText(/only listens on localhost/)).toBeNull());
    const reveal = await view.findByRole("button", { name: "Show pairing code" });
    await act(async () => {
      reveal.click();
    });
    expect(view.getByText(/token=pair-token-applied/).textContent).toContain("127.0.0.1");
  });

  test("Refresh re-reads the server status into the pair panel", async () => {
    // The LAN panel and the pair panel each read the status once on mount.
    const view = renderWithLanPanel([LOOPBACK_ONLY, LOOPBACK_ONLY, LAN_EXPOSED]);

    const before = await view.findByText(/token=\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022/);
    expect(before.textContent).toContain("127.0.0.1");
    expect(view.queryByText(/only listens on localhost/)).not.toBeNull();

    // Two Refresh buttons render (sessions, LAN panel); the LAN panel's one re-reads the status.
    const lanPanel = view.container.querySelector('[data-setting-id="lan-bind"]') as HTMLElement;
    const refresh = within(lanPanel).getByRole("button", { name: "Refresh" });
    await act(async () => {
      refresh.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await waitFor(() => expect(view.queryByText(/only listens on localhost/)).toBeNull());
    const reveal = await view.findByRole("button", { name: "Show pairing code" });
    await act(async () => {
      reveal.click();
    });
    expect(view.getByText(/token=pair-token-applied/).textContent).toContain("127.0.0.1");
  });
});
