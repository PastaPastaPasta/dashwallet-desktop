import { useEffect, useState } from "react";

/** `value`, once it has stayed the same for `ms`. A value `atOnce` accepts does not wait (a cleared
 * search field), and the value before it is dropped, so it cannot come back for the next one. */
export function useDebounced<T>(value: T, ms: number, atOnce?: (value: T) => boolean): T {
  const [v, setV] = useState(value);
  const now = atOnce?.(value) === true;
  useEffect(() => {
    if (now) {
      setV(value);
      return;
    }
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms, now]);
  return now ? value : v;
}
