import { useEffect, useState } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";

import { Switch } from "@/browser/components/Switch/Switch";
import { useAPI, useLiveAPI } from "@/browser/contexts/API";
import type { CredentialStatus } from "@/common/orpc/schemas/credentials";
import { getErrorMessage } from "@/common/utils/errors";

const TITLE = "Keep provider keys in the macOS Keychain";

function Detail(props: { status: CredentialStatus }) {
  const { protection, storage } = props.status;
  if (protection.state === "protected") {
    return (
      <>
        Provider keys and sign-ins are in the Keychain. Agents and other programs you run cannot
        read them. When you turn this off, macOS asks you to confirm, and Xum writes them back to
        its config files. Do that before you go back to an older version of Xum.
      </>
    );
  }
  return (
    <>
      Provider keys and sign-ins are in files in the Xum home folder, which every program you run
      can read{storage === "file" ? "." : `: ${protection.reason}.`}
    </>
  );
}

/** Where provider credentials are stored, with what the user should still do about old copies. */
export function CredentialProtectionSettings() {
  const { api } = useAPI();
  const offline = useLiveAPI() == null;
  const [status, setStatus] = useState<CredentialStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!api) return;
    let stale = false;
    api.credentials.status().then(
      (next) => {
        if (!stale) setStatus(next);
      },
      (err: unknown) => {
        if (!stale) setError(getErrorMessage(err));
      }
    );
    return () => {
      stale = true;
    };
  }, [api]);

  const change = async (enabled: boolean) => {
    if (!api) return;
    setSaving(true);
    setError(null);
    try {
      const result = await api.credentials.setStorage({ storage: enabled ? "keychain" : "file" });
      if (result.success) setStatus(result.data);
      else setError(result.error);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  if (status === null) return error && <p className="text-destructive text-xs">{error}</p>;

  const isProtected = status.protection.state === "protected";
  // Without a helper that works here, the switch could only fail.
  const canChange = isProtected || status.storage === "file";
  const Icon = isProtected ? ShieldCheck : ShieldAlert;
  return (
    <div className="space-y-2">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-foreground flex items-center gap-1.5 text-sm font-medium">
            <Icon className="h-4 w-4 shrink-0" aria-hidden />
            {TITLE}
          </h3>
          <p className="text-content-secondary mt-1 text-xs">
            <Detail status={status} />
          </p>
        </div>
        <Switch
          checked={isProtected}
          disabled={!canChange || saving || offline}
          onCheckedChange={(enabled) => void change(enabled)}
          aria-label={TITLE}
        />
      </div>
      {error && <p className="text-destructive text-xs">{error}</p>}
      {status.kept.length > 0 && (
        <div className="text-content-secondary text-xs">
          Still in a file:
          <ul className="mt-1 list-disc pl-4 break-words">
            {status.kept.map(({ provider, field, reason }) => (
              <li key={`${provider} ${field}`}>
                {provider} ({field}): {reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {status.leftovers.length > 0 && (
        <div className="text-content-secondary text-xs">
          Old copies in the Xum home folder still hold keys. Delete them, then replace those keys at
          their providers, because other programs could have read them:
          <ul className="mt-1 list-disc pl-4 font-mono break-all">
            {status.leftovers.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
