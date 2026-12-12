// The directory downloads by itself the first time Explore opens. Someone who deleted it is not
// given it back unasked: that choice is remembered here, per network, on this device.

const key = (net: string) => `dw.explore.removed.${net}`;

export function exploreRemoved(net: string): boolean {
  try {
    return localStorage.getItem(key(net)) === "1";
  } catch {
    return false;
  }
}

export function setExploreRemoved(net: string, removed: boolean) {
  try {
    if (removed) localStorage.setItem(key(net), "1");
    else localStorage.removeItem(key(net));
  } catch {
    // Without storage the directory simply downloads again next time.
  }
}

/** Networks whose directory was checked this app run (Spend & buy checks once per run). */
export const checkedThisRun = new Set<string>();
