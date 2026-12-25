// Keeping the screen on while somebody looks at it without touching it: hands
// on a piano count for nothing with a phone or a laptop.

/** The screen doesn't go dark by itself until the function returned here is called. */
export function keepAwake() {
  let lock = null, over = false;
  const ask = async () => {
    if (!navigator.wakeLock || document.visibilityState !== "visible") return;
    try {
      const mine = await navigator.wakeLock.request("screen");
      if (over) mine.release(); else lock = mine;
    } catch { /* a nearly empty battery, for one: then it goes dark as usual */ }
  };
  document.addEventListener("visibilitychange", ask);          // the system takes it back when the page is out of sight
  ask();
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", ask);
    if (lock) lock.release().catch(() => {});
  };
}
