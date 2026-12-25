import { useEffect, useState } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";

import { Switch } from "@/browser/components/Switch/Switch";
import { useAPI, useLiveAPI } from "@/browser/contexts/API";
import type { CredentialStatus } from "@/common/orpc/schemas/credentials";
import { getErrorMessage } from "@/common/utils/errors";

const TITLE = "Protect provider keys";

const PROTECTED_DETAIL: Record<CredentialStatus["platform"], string> = {
  macos:
    "Provider keys and sign-ins are in the macOS Keychain. Agents and other programs you run cannot read them. When you turn this off, macOS asks you to confirm, and Xum writes them back to its config files. Do that before you go back to an older version of Xum.",
  linux:
    "Provider keys and sign-ins are in a store that only Xum's credential helper can read, not agents or other programs you run. To go back to an older version of Xum, first run “sudo /usr/local/libexec/xum-credential-broker allow-export”, then turn this off. Xum writes the keys back to its config files.",
  windows:
    "Provider keys and sign-ins are in a store that only Xum's credential service can read, not agents or other programs you run. To go back to an older version of Xum, first run “xum credentials allow-export”, then turn this off. Xum writes the keys back to its config files.",
  other: "Provider keys and sign-ins are in a protected store.",
};

function detailOf({ platform, protection, storage }: CredentialStatus): string {
  if (protection.state === "protected") return PROTECTED_DETAIL[platform];
  const where =
    "Provider keys and sign-ins are in files in the Xum home folder, which every program you run can read";
  return storage === "file" ? `${where}.` : `${where}: ${protection.reason}.`;
}

function KeptCredentials({ kept }: Pick<CredentialStatus, "kept">) {
  if (kept.length === 0) return null;
  return (
    <div className="text-content-secondary text-xs">
      Still in a file:
      <ul className="mt-1 list-disc pl-4 break-words">
        {kept.map(({ provider, field, reason }) => (
          <li key={`${provider} ${field}`}>
            {provider} ({field}): {reason}
          </li>
        ))}
      </ul>
    </div>
  );
}

function LeftoverCopies({ leftovers }: Pick<CredentialStatus, "leftovers">) {
  if (leftovers.length === 0) return null;
  return (
    <div className="text-content-secondary text-xs">
      Old copies in the Xum home folder still hold keys. Delete them, then replace those keys at
      their providers, because other programs could have read them:
      <ul className="mt-1 list-disc pl-4 font-mono break-all">
        {leftovers.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
    </div>
  );
}

function useCredentialStorage() {
  const { api } = useAPI();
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
      const result = await api.credentials.setStorage({ storage: enabled ? "protected" : "file" });
      if (result.success) setStatus(result.data);
      else setError(result.error);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return { status, saving, error, change };
}

/** Where provider credentials are stored, with what the user should still do about old copies. */
export function CredentialProtectionSettings() {
  const { status, saving, error, change } = useCredentialStorage();
  const offline = useLiveAPI() == null;
  const errorLine = error && <p className="text-error text-xs">{error}</p>;
  if (status === null) return errorLine;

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
          <p className="text-content-secondary mt-1 text-xs">{detailOf(status)}</p>
        </div>
        <Switch
          checked={isProtected}
          disabled={!canChange || saving || offline}
          onCheckedChange={(enabled) => void change(enabled)}
          aria-label={TITLE}
        />
      </div>
      {errorLine}
      <KeptCredentials kept={status.kept} />
      <LeftoverCopies leftovers={status.leftovers} />
    </div>
  );
}
