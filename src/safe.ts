/** Resolves with `fallback` when `p` takes longer than `ms` or rejects. */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

/** Runs fn and returns fallback if it throws synchronously or rejects. */
export async function safe<T>(fn: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

/** Shows uncaught errors in a visible status line instead of failing silently. */
export function installErrorBanner(): void {
  const show = (text: string) => {
    let bar = document.getElementById("fatal-bar");
    if (!bar) {
      bar = document.createElement("p");
      bar.id = "fatal-bar";
      bar.setAttribute("role", "alert");
      bar.style.cssText =
        "position:fixed;left:8px;right:8px;bottom:8px;z-index:99;margin:0;padding:10px 14px;border-radius:10px;background:#7a1f12;color:#fff;font:14px/1.4 system-ui,sans-serif";
      document.body.append(bar);
    }
    bar.textContent = `Fehler: ${text.slice(0, 300)}`;
  };
  window.addEventListener("error", (event) => show(event.message || "Unbekannter Fehler"));
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    show(reason instanceof Error ? reason.message : String(reason));
  });
}

/** Removes the static "Wird geladen" placeholder once the app is up. */
export function markReady(): void {
  document.documentElement.classList.add("ready");
  document.getElementById("boot")?.remove();
}

export const store = {
  get(key: string): string | null {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key: string, value: string): void {
    try { localStorage.setItem(key, value); } catch { /* storage blocked */ }
  },
};
