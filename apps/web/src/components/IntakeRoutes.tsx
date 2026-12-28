import { useCallback, useLayoutEffect, useState, type ReactNode } from "react";
import { Route, Routes, useLocation, useMatch, type Location } from "react-router-dom";
import { IntakeSourceContext, IntakeSourceSuspended } from "../lib/intakeSource";
import { IntakeReviewPage } from "../pages/IntakeReviewPage";

/** Keep a live capture only for its own review, inside the identity gate. */
export function IntakeRoutes({ children }: { children: ReactNode }) {
  const location = useLocation();
  const review = useMatch("/intake/:id");
  const [source, setSource] = useState<{ location: Location; id: string } | null>(null);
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
      {!review || suspended ? (
        <IntakeSourceContext.Provider value={retain}>
          <IntakeSourceSuspended.Provider value={suspended}>
            <div hidden={suspended}>
              <Routes location={suspended ? source.location : location}>{children}</Routes>
            </div>
          </IntakeSourceSuspended.Provider>
        </IntakeSourceContext.Provider>
      ) : null}
      {review ? (
        <Routes>
          <Route path="/intake/:id" element={
            <IntakeReviewPage key={review.params.id} hasSource={suspended} onConsumed={() => setSource(null)} />
          } />
        </Routes>
      ) : null}
    </>
  );
}
