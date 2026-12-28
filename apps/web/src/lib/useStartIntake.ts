import { useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "./api";
import { localizedErrorMessage } from "./errorMessage";
import { useStrings } from "./strings";
import { IntakeSourceContext, IntakeSourceSuspended } from "./intakeSource";

export function useIntakeSourceSuspended() {
  return useContext(IntakeSourceSuspended);
}

export function useStartIntake(onPendingChange?: (pending: boolean) => void) {
  const navigate = useNavigate();
  const retainSource = useContext(IntakeSourceContext);
  const releaseSource = useRef<(() => void) | undefined>(undefined);
  const strings = useStrings();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useRef(false);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      releaseSource.current?.();
    };
  }, []);
  const start = useCallback(
    async (input: {
      text?: string | null;
      files?: readonly File[];
      scope?: "household" | "work";
    }, onStarted?: () => void) => {
      if (inFlight.current) return false;
      inFlight.current = true;
      onPendingChange?.(true);
      setPending(true);
      setError(null);
      try {
        const result = await api.createIntake(input);
        if (!active.current) return false;
        onStarted?.();
        releaseSource.current = retainSource?.(result.id);
        const reviewPath = `/intake/${result.id}`;
        navigate(reviewPath, { state: { intakeReviewPath: reviewPath } });
        return true;
      } catch (cause) {
        if (active.current) setError(localizedErrorMessage(cause, strings));
        throw cause;
      } finally {
        inFlight.current = false;
        if (active.current) {
          setPending(false);
          onPendingChange?.(false);
        }
      }
    },
    [navigate, retainSource, strings, onPendingChange],
  );
  return { start, pending, error };
}
