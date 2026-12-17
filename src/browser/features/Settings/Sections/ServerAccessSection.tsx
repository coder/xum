import { useCallback, useEffect, useState } from "react";
import { renderSVG } from "uqr";
import {
  SETTINGS_GROUP_HEADING_CLASS,
  SettingsAnchor,
  SettingsMark,
} from "../Components/SettingsLayout";
import { ConfigurableBindUrlControls } from "./ExperimentsSection";
import { buildConnectionLink, pairingBaseUrls } from "./pairDeviceQr";
import { useExperimentValue } from "@/browser/hooks/useExperiments";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import { Button } from "@/browser/components/Button/Button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/browser/components/SelectPrimitive/SelectPrimitive";
import { useAPI, useLiveAPI, type APIClient } from "@/browser/contexts/API";
import { isConnectionLostError } from "@/browser/contexts/connectionLink";
import type { ApiServerStatus, ServerAuthSession } from "@/common/orpc/types";
import { getErrorMessage } from "@/common/utils/errors";

function formatTimestamp(timestampMs: number): string {
  return new Date(timestampMs).toLocaleString();
}

function formatRelativeTime(timestampMs: number): string {
  const deltaMs = Date.now() - timestampMs;
  if (!Number.isFinite(deltaMs) || deltaMs < 0) {
    return "just now";
  }

  const minuteMs = 60_000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;

  if (deltaMs < minuteMs) {
    return "just now";
  }

  if (deltaMs < hourMs) {
    return `${Math.floor(deltaMs / minuteMs)}m ago`;
  }

  if (deltaMs < dayMs) {
    return `${Math.floor(deltaMs / hourMs)}h ago`;
  }

  return `${Math.floor(deltaMs / dayMs)}d ago`;
}

function SessionRow(props: {
  session: ServerAuthSession;
  disabled: boolean;
  revoking: boolean;
  onRevoke: () => void;
}) {
  const session = props.session;
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-foreground truncate text-sm font-medium">
          {session.label}
          {session.isCurrent ? " (Current)" : ""}
        </div>
        <div className="text-muted text-xs">
          Last active {formatRelativeTime(session.lastUsedAtMs)} · Created{" "}
          {formatTimestamp(session.createdAtMs)}
        </div>
      </div>

      <Button
        variant={session.isCurrent ? "destructive" : "ghost"}
        size="sm"
        onClick={props.onRevoke}
        disabled={props.disabled || props.revoking}
      >
        {props.revoking ? "Revoking..." : session.isCurrent ? "Log out" : "Revoke"}
      </Button>
    </div>
  );
}

export function ServerAccessSection() {
  const { api, retry } = useAPI();
  // Offline, the kept sessions stay on screen, but every action is disabled: it could not reach
  // the server, and a click must not look like it did something.
  const offline = useLiveAPI() == null;
  const [sessions, setSessions] = useState<ServerAuthSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);

  const refreshSessions = useCallback(async () => {
    if (!api) {
      // Offline, keep the shown sessions: the reconnect reloads them.
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const nextSessions = await api.serverAuth.listSessions();
      setSessions(nextSessions);
    } catch (refreshError) {
      // A lost connection is no load failure: keep the shown sessions for the reconnect.
      if (isConnectionLostError(refreshError)) return;
      const message = getErrorMessage(refreshError);
      setError(message);
      setSessions([]);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  const handleRevokeSession = useCallback(
    async (session: ServerAuthSession) => {
      if (!api) {
        return;
      }

      setRevokingSessionId(session.id);
      setError(null);

      try {
        const result = await api.serverAuth.revokeSession({ sessionId: session.id });
        if (!result.removed) {
          setError("Session not found");
        }
      } catch (revokeError) {
        const message = getErrorMessage(revokeError);
        setError(message);
      } finally {
        setRevokingSessionId(null);
      }

      await refreshSessions();

      if (session.isCurrent) {
        retry();
      }
    },
    [api, refreshSessions, retry]
  );

  const handleRevokeOthers = useCallback(async () => {
    if (!api) {
      return;
    }

    setRevokingOthers(true);
    setError(null);

    try {
      await api.serverAuth.revokeOtherSessions();
    } catch (revokeError) {
      const message = getErrorMessage(revokeError);
      setError(message);
    } finally {
      setRevokingOthers(false);
    }

    await refreshSessions();
  }, [api, refreshSessions]);

  const currentSession = sessions.find((session) => session.isCurrent) ?? null;
  const hasOtherSessions = sessions.some((session) => !session.isCurrent);
  // Revoke-other requires a current cookie-backed session id; bearer-token auth
  // has no current session and should not expose a no-op destructive action.
  const canRevokeOtherSessions = currentSession != null && hasOtherSessions;

  return (
    <div className="space-y-4">
      <div>
        <SettingsMark id="server-sessions" />
        <h3 className="text-foreground text-sm font-medium">Server access sessions</h3>
        <p className="text-muted mt-1 text-xs">
          Manage browser sessions for this server. Revoke devices you no longer trust.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void refreshSessions()}
          disabled={loading || offline}
        >
          Refresh
        </Button>
        <Button
          variant="destructive"
          size="sm"
          onClick={() => {
            void handleRevokeOthers();
          }}
          disabled={loading || offline || revokingOthers || !canRevokeOtherSessions}
        >
          {revokingOthers ? "Revoking..." : "Revoke other sessions"}
        </Button>
      </div>

      {error ? <div className="text-destructive text-xs">{error}</div> : null}

      {/* A reload (Refresh, reconnect) keeps the shown sessions: "Loading" only replaces an empty list. */}
      {loading && sessions.length === 0 ? (
        <div className="text-muted text-xs">Loading sessions...</div>
      ) : sessions.length === 0 ? (
        <div className="text-muted text-xs">No active sessions found.</div>
      ) : (
        <div className="border-border-light divide-border-light divide-y rounded-md border">
          {sessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              disabled={loading || offline}
              revoking={revokingSessionId === session.id}
              onRevoke={() => {
                void handleRevokeSession(session);
              }}
            />
          ))}
        </div>
      )}

      {currentSession ? (
        <p className="text-muted text-xs">
          Current session last active {formatRelativeTime(currentSession.lastUsedAtMs)}.
        </p>
      ) : null}

      <ConnectionSettings />
    </div>
  );
}

function useServerStatus() {
  const api = useLiveAPI();
  const [snapshot, setSnapshot] = useState<{ api: APIClient; status: ApiServerStatus } | null>(
    null
  );
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!api) {
      setSnapshot(null);
      return;
    }
    let stale = false;
    setFailed(false);
    api.server
      .getApiServerStatus()
      .then((status) => {
        if (!stale) setSnapshot({ api, status });
      })
      .catch(() => {
        if (!stale) setFailed(true);
      });
    return () => {
      stale = true;
    };
  }, [api, revision]);

  const refresh = () => {
    setSnapshot(null);
    setRevision(revision + 1);
  };
  return {
    api,
    status: snapshot?.api === api ? snapshot.status : null,
    failed,
    refresh,
    onApplied: (status: ApiServerStatus) => {
      if (api) setSnapshot({ api, status });
    },
  };
}

function ConnectionSettings() {
  const lanEnabled = useExperimentValue(EXPERIMENT_IDS.CONFIGURABLE_BIND_URL);
  const { api, status, failed, refresh, onApplied } = useServerStatus();
  if (!api) return null;
  return (
    <>
      {lanEnabled && status && (
        <section className="space-y-2 pt-4">
          <div className="px-1">
            <h3 className={SETTINGS_GROUP_HEADING_CLASS}>LAN / VPN access</h3>
            <div className="text-content-secondary mt-1 text-xs">
              Bind host, port and web UI for the API server (experimental).
            </div>
          </div>
          <SettingsAnchor
            id="lan-bind"
            className="border-border-light overflow-hidden rounded-lg border"
          >
            <ConfigurableBindUrlControls status={status} refresh={refresh} onApplied={onApplied} />
          </SettingsAnchor>
        </section>
      )}
      <section className="space-y-2 pt-4">
        <h3 className={SETTINGS_GROUP_HEADING_CLASS}>Pair device</h3>
        <SettingsAnchor
          id="pair-device"
          className="border-border-light overflow-hidden rounded-lg border"
        >
          <div className="bg-background-secondary text-muted space-y-3 px-4 py-3 text-xs">
            {failed ? (
              <Button size="sm" variant="outline" onClick={refresh}>
                Retry loading server status
              </Button>
            ) : status ? (
              <PairDeviceForm status={status} />
            ) : (
              "Loading server status…"
            )}
          </div>
        </SettingsAnchor>
      </section>
    </>
  );
}

function PairDeviceForm(props: { status: ApiServerStatus }) {
  const { status } = props;
  const urls = pairingBaseUrls(status);
  const [choice, setChoice] = useState<string>();
  const selected = choice && urls.includes(choice) ? choice : urls[0];
  if (!status.running) return <>Server is not running.</>;
  if (!status.token)
    return (
      <>
        This server runs without an auth token. Restart it with token authentication to pair a
        device.
      </>
    );
  if (!selected)
    return (
      <>
        This server only listens on localhost or has no network address. Enable “Expose API server
        on LAN/VPN” in Settings → Experiments, then choose a trusted network under LAN / VPN access.
      </>
    );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-foreground text-sm">Server address</div>
        <Select value={selected} onValueChange={setChoice}>
          <SelectTrigger
            aria-label="Pairing address"
            className="border-border-medium bg-background-secondary hover:bg-hover h-9 w-64 max-w-full cursor-pointer rounded-md border px-3 text-sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {urls.map((url) => (
              <SelectItem key={url} value={url}>
                {url}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p>
        In the Xum iOS app, choose Scan QR Code. Anyone who scans this code gets full access to the
        server. Only pair on a trusted network.
      </p>
      <PairingCode key={selected} address={selected} token={status.token} />
    </>
  );
}

function PairingCode(props: { address: string; token: string }) {
  const [shown, setShown] = useState<{ token: string; image: string | null }>();
  const visible = shown?.token === props.token;
  function toggle() {
    if (visible) {
      setShown(undefined);
      return;
    }
    try {
      const svg = renderSVG(buildConnectionLink(props.address, props.token), {
        ecc: "M",
        border: 4,
      });
      setShown({ token: props.token, image: `data:image/svg+xml,${encodeURIComponent(svg)}` });
    } catch {
      setShown({ token: props.token, image: null });
    }
  }
  return (
    <>
      <Button size="sm" variant="outline" onClick={toggle} aria-expanded={visible}>
        {visible ? "Hide pairing code" : "Show pairing code"}
      </Button>
      {visible &&
        (shown.image ? (
          <img src={shown.image} className="size-52 max-w-full" alt="Pairing QR code" />
        ) : (
          <p role="alert">
            The connection link is too long for a QR code. Enter the server address and token
            manually.
          </p>
        ))}
    </>
  );
}
