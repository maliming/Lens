import { useCallback, useRef, useState } from 'react';

// Right padding for an input whose trailing controls are absolutely positioned
// over it. Those controls change width with state (clear / kbd hint / stop) and
// with locale, so a fixed pr-* either cuts the text off early or lets it run
// under the buttons. Attach the returned ref to the trailing element (or to each
// alternative when only one renders at a time); inset is 0 while none is mounted.
export function useTrailingInset(gap = 6) {
  const [inset, setInset] = useState(0);
  const observerRef = useRef<ResizeObserver | null>(null);

  const ref = useCallback((el: HTMLElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!el) {
      setInset(0);
      return;
    }
    const measure = () => {
      const right = parseFloat(getComputedStyle(el).right) || 0;
      setInset(Math.ceil(right + el.offsetWidth + gap));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observerRef.current = observer;
  }, [gap]);

  return [ref, inset] as const;
}
