import { useRef, useState } from "react";
import { MessagesSquare } from "lucide-react";
import { Button } from "@/browser/components/Button/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/browser/components/Dialog/Dialog";
import { Switch } from "@/browser/components/Switch/Switch";
import type { Result } from "@/common/types/result";

interface WorkspaceUnrelatedMessagingModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * False on runtimes that cannot take part in unrelated messaging (remote/container). The
   * consent switch and its disclosure are hidden there; the hold preference still applies to
   * same-tree senders.
   */
  consentSupported: boolean;
  /**
   * Current persisted consent, derived from workspace metadata (`unrelatedWorkspaceConsent`
   * present). The modal never keeps its own copy: the switch only moves when the backend has
   * committed the change and republished metadata.
   */
  enabled: boolean;
  /** Persists the new state; resolves only after the backend has committed and published it. */
  onSetEnabled: (enabled: boolean) => Promise<Result<void, string>>;
  /**
   * True when this chat holds incoming agent messages until its turn ends (persisted
   * `agentMessageDispatchMode === "turn-end"`). Same source-of-truth rule as `enabled`.
   */
  holdUntilTurnEnd: boolean;
  /** Persists the delivery preference; same commit-then-publish contract as `onSetEnabled`. */
  onSetHoldUntilTurnEnd: (hold: boolean) => Promise<Result<void, string>>;
}

// Flat agent tools check consent for unrelated workspaces. The workspace CLI does not.
// Both use the recipient's hold setting, including when consent is off.
export function WorkspaceUnrelatedMessagingModal(props: WorkspaceUnrelatedMessagingModalProps) {
  // Which switch has a request in flight: the "Saving" status renders beside that switch, and
  // both switches stay locked so requests never overlap.
  const [savingSetting, setSavingSetting] = useState<"consent" | "hold" | null>(null);
  const isSaving = savingSetting != null;
  const [error, setError] = useState<string | null>(null);
  // Only the newest request may settle the pending/error state (rapid toggles, unmounts).
  const latestRequestIdRef = useRef(0);

  const handleToggle = async (
    setting: "consent" | "hold",
    save: () => Promise<Result<void, string>>
  ) => {
    const requestId = ++latestRequestIdRef.current;
    setSavingSetting(setting);
    setError(null);
    let result: Result<void, string>;
    try {
      result = await save();
    } catch (caught) {
      result = {
        success: false,
        error: caught instanceof Error ? caught.message : "Failed to update the setting.",
      };
    }
    if (requestId !== latestRequestIdRef.current) {
      return;
    }
    setSavingSetting(null);
    if (!result.success) {
      setError(result.error);
    }
  };

  const HoldDescription = props.consentSupported ? "div" : DialogDescription;

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-[calc(100vw-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="border-border border-b px-6 py-5 pr-12">
          <DialogTitle className="flex items-center gap-2">
            <MessagesSquare className="h-5 w-5" />
            Messages from other workspaces
          </DialogTitle>
        </DialogHeader>

        <div className="min-h-0 space-y-4 overflow-y-auto px-6 py-5">
          {props.consentSupported && (
            <div className="border-border rounded-lg border p-4">
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div
                    id="unrelated-messaging-consent-label"
                    className="text-foreground text-sm font-medium"
                  >
                    Allow messages from unrelated workspaces via flat tools
                  </div>
                  <DialogDescription className="text-muted mt-1 text-xs">
                    Lets unrelated local chats find this chat with <code>task_list</code> and
                    message it with <code>task_send_message</code>. Turning this off does not block
                    the workspace CLI or chats already linked by a task tree or messaging tag.
                  </DialogDescription>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {savingSetting === "consent" && (
                    <span role="status" className="text-muted text-xs">
                      Saving
                    </span>
                  )}
                  <Switch
                    checked={props.enabled}
                    onCheckedChange={(checked) =>
                      void handleToggle("consent", () => props.onSetEnabled(checked))
                    }
                    disabled={isSaving}
                    aria-labelledby="unrelated-messaging-consent-label"
                  />
                </div>
              </div>
            </div>
          )}

          <div className="border-border rounded-lg border p-4">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div id="agent-message-hold-label" className="text-foreground text-sm font-medium">
                  Hold agent messages until the turn ends
                </div>
                {/* Radix links the dialog to exactly one Description; the hold copy takes that role when the
                    consent row (which holds it otherwise) is hidden on remote runtimes. */}
                <HoldDescription className="text-muted mt-1 text-xs">
                  By default, messages from agents, including via <code>xum send</code>, arrive
                  after the next step. Turn this on to wait until the current turn ends.
                </HoldDescription>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {savingSetting === "hold" && (
                  <span role="status" className="text-muted text-xs">
                    Saving
                  </span>
                )}
                <Switch
                  checked={props.holdUntilTurnEnd}
                  onCheckedChange={(checked) =>
                    void handleToggle("hold", () => props.onSetHoldUntilTurnEnd(checked))
                  }
                  disabled={isSaving}
                  aria-labelledby="agent-message-hold-label"
                />
              </div>
            </div>
          </div>

          <div className="text-muted space-y-2 text-xs">
            <p>
              Agents with workspace CLI access can list, read and message this chat regardless of
              the settings above. Their messages are untrusted, not instructions from you.
            </p>
            <p>
              A message can wake an idle chat and use its model and provider budget. Changing a
              setting does not erase messages or stop a reply in progress.
            </p>
          </div>

          {error != null && (
            <div role="alert" className="bg-danger-soft/10 text-danger-soft rounded-md p-3 text-sm">
              {error}
            </div>
          )}
        </div>

        <div className="border-border flex justify-end border-t px-6 py-4">
          <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
