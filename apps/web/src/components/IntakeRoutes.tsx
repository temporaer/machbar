import { useCallback, useLayoutEffect, useState, type ReactNode } from "react";
import { Route, Routes, useLocation, useMatch, type Location } from "react-router-dom";
import { IntakeSourceContext, IntakeSourceDirty, IntakeSourceSuspended } from "../lib/intakeSource";
import { IntakeReviewPage } from "../pages/IntakeReviewPage";

/** Keep a live capture only for its own review, inside the identity gate. */
export function IntakeRoutes({ children }: { children: ReactNode }) {
  const location = useLocation();
  const review = useMatch("/intake/:id");
  const [source, setSource] = useState<{ location: Location; id: string } | null>(null);
  const [sourceDirty, setSourceDirty] = useState(false);
  const retain = useCallback((id: string) => {
    const next = { location, id };
    setSource(next);
    return () => setSource(current => current === next ? null : current);
  }, [location]);
  const suspended = source !== null && review?.params.id === source.id;
  useLayoutEffect(() => {
    if (!suspended && source && location !== source.location) setSource(null);
  }, [location, source, suspended]);

  return (
    <>
      {suspended || (!review && (!source || source.location.key === location.key)) ? (
        <IntakeSourceContext.Provider value={retain}>
          <IntakeSourceSuspended.Provider value={suspended}>
            <IntakeSourceDirty.Provider value={setSourceDirty}>
              <div hidden={suspended}>
                <Routes location={suspended ? source.location : location}>{children}</Routes>
              </div>
            </IntakeSourceDirty.Provider>
          </IntakeSourceSuspended.Provider>
        </IntakeSourceContext.Provider>
      ) : null}
      {review ? (
        <Routes>
          <Route path="/intake/:id" element={
            <IntakeReviewPage key={review.params.id} sourceKey={suspended ? source.location.key : null}
              sourceDirty={sourceDirty} onConsumed={() => setSource(null)} />
          } />
        </Routes>
      ) : null}
    </>
  );
}
