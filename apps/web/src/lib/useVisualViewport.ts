import { useLayoutEffect, type RefObject } from "react";

/** Soft keyboards can resize or pan only the visual viewport. */
export function useVisualViewport(ref: RefObject<HTMLElement>, surface: "sheet" | "share", active: boolean) {
  useLayoutEffect(() => {
    const element = ref.current;
    const viewport = window.visualViewport;
    if (!active || !element || !viewport) return;
    const prefix = `--${surface}-viewport-`;
    const update = () => {
      element.style.setProperty(`${prefix}top`, `${viewport.offsetTop}px`);
      element.style.setProperty(`${prefix}left`, `${viewport.offsetLeft}px`);
      element.style.setProperty(`${prefix}height`, `${viewport.height}px`);
      element.style.setProperty(`${prefix}width`, `${viewport.width}px`);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      for (const dimension of ["top", "left", "height", "width"]) {
        element.style.removeProperty(`${prefix}${dimension}`);
      }
    };
  }, [ref, surface, active]);
}
