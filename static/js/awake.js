// Keeping the screen on while somebody looks at it without touching it: hands
// on a piano count for nothing with a phone or a laptop.

/** The screen doesn't go dark by itself until the function returned here is called. */
export function keepAwake() {
  let lock = null, over = false;
  const ask = async () => {
    if (!navigator.wakeLock || document.visibilityState !== "visible") return;
    try {
      const mine = await navigator.wakeLock.request("screen");
      document.removeEventListener("click", ask);
      if (over) mine.release(); else lock = mine;
    } catch {
      // A nearly empty battery, for one: then it goes dark as usual. But Safari also refuses as long as
      // nobody has clicked, and a page that was loaded anew goes on with its work without a click.
      if (!over) document.addEventListener("click", ask, { once: true });
    }
  };
  document.addEventListener("visibilitychange", ask);          // the system takes it back when the page is out of sight
  ask();
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", ask);
    document.removeEventListener("click", ask);
    if (lock) lock.release().catch(() => {});
  };
}
