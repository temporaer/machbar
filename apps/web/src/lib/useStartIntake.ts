import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "./api";
import { localizedErrorMessage } from "./errorMessage";
import { useStrings } from "./strings";

export function useStartIntake(onPendingChange?: (pending: boolean) => void) {
  const navigate = useNavigate();
  const strings = useStrings();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useRef(false);
  const inFlight = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const start = useCallback(
    async (input: {
      text?: string | null;
      files?: readonly File[];
      scope?: "household" | "work";
    }) => {
      if (inFlight.current) return false;
      inFlight.current = true;
      onPendingChange?.(true);
      setPending(true);
      setError(null);
      try {
        const result = await api.createIntake(input);
        if (!active.current) return false;
        navigate(`/intake/${result.id}`);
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
    [navigate, strings, onPendingChange],
  );
  return { start, pending, error };
}
