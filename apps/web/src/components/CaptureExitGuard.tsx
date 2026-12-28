import { useContext, useEffect, useLayoutEffect } from "react";
import { useBeforeUnload, useBlocker } from "react-router-dom";
import { useStrings } from "../lib/strings";
import { IntakeSourceDirty, IntakeSourceSuspended } from "../lib/intakeSource";
import { BottomSheet } from "./BottomSheet";

interface ExitRequest {
  pending: boolean;
  onNavigationDiscard?: () => void;
  onDiscard?: () => void;
  onStay?: () => void;
}

export function CaptureExitGuard(props: ExitRequest) {
  const suspended = useContext(IntakeSourceSuspended);
  const reportDirty = useContext(IntakeSourceDirty);
  useBeforeUnload(event => event.preventDefault());
  useLayoutEffect(() => {
    if (!suspended || !reportDirty) return;
    reportDirty(true);
    return () => reportDirty(false);
  }, [suspended, reportDirty]);
  return suspended ? null : <ActiveCaptureExitGuard {...props} />;
}

function ActiveCaptureExitGuard({ pending, onNavigationDiscard, onDiscard, onStay }: ExitRequest) {
  const strings = useStrings();
  const blocker = useBlocker(({ nextLocation, historyAction }) =>
    historyAction !== "PUSH" || nextLocation.state?.intakeReviewPath !== nextLocation.pathname,
  );
  useEffect(() => {
    if (pending && blocker.state === "blocked") blocker.reset();
  }, [blocker, pending]);
  if (pending || (!onDiscard && blocker.state !== "blocked")) return null;
  const stay = () => {
    if (blocker.state === "blocked") blocker.reset();
    onStay?.();
  };
  return (
    <BottomSheet title={strings.projectAiPromptDiscardTitle} onClose={stay} stackPriority={2}>
      <div className="stack">
        <p>{strings.captureDiscardWarning}</p>
        <div className="row">
          <button type="button" className="btn" onClick={stay}>{strings.projectAiPromptKeepEditing}</button>
          <button type="button" className="btn" onClick={() => {
            if (blocker.state === "blocked") {
              onNavigationDiscard?.();
              blocker.proceed();
            } else onDiscard?.();
          }}>{strings.discard}</button>
        </div>
      </div>
    </BottomSheet>
  );
}
