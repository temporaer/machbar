import { createContext } from "react";

// Only the mounted source owns drafts and Files. History never receives a copy.
export const IntakeSourceSuspended = createContext(false);
export const IntakeSourceContext = createContext<((id: string) => () => void) | null>(null);
