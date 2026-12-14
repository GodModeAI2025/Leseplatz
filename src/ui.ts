/** Dialogs and toasts rendered on the page (no window.confirm / alert / prompt). */

export type DialogAction<T> = { label: string; value: T; kind?: "primary" | "danger" | "plain" };

export type DialogOptions<T> = {
  title: string;
  body?: string | Node;
  actions: Array<DialogAction<T>>;
  /** Value returned for Escape and a click on the dimmed backdrop. */
  dismiss: T;
  /** Index of the action that gets focus. Defaults to the first primary action. */
  focus?: number;
  /** Called after mounting, with the action buttons in order. */
  onMount?: (parts: { root: HTMLElement; buttons: HTMLButtonElement[] }) => void;
};

let dialogSeq = 0;

export function openDialog<T>(options: DialogOptions<T>): Promise<T> {
  return new Promise<T>((resolve) => {
    const opener = document.activeElement as HTMLElement | null;
    const id = `dlg-${++dialogSeq}`;
    const scrim = document.createElement("div");
    scrim.className = "scrim";
    const box = document.createElement("div");
    box.className = "dialog";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-labelledby", `${id}-title`);

    const grip = document.createElement("div");
    grip.className = "dialog-grip";
    grip.setAttribute("aria-hidden", "true");
    const title = document.createElement("h2");
    title.id = `${id}-title`;
    title.textContent = options.title;
    box.append(grip, title);

    if (options.body !== undefined) {
      const body = document.createElement("div");
      body.className = "dialog-body";
      if (typeof options.body === "string") {
        for (const part of options.body.split("\n\n")) {
          const p = document.createElement("p");
          p.textContent = part;
          body.append(p);
        }
      } else body.append(options.body);
      box.append(body);
    }

    const row = document.createElement("div");
    row.className = "dialog-actions";
    const buttons = options.actions.map((action) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = action.label;
      button.className = action.kind === "primary" ? "primary" : action.kind === "danger" ? "danger" : "ghost";
      button.addEventListener("click", () => close(action.value));
      row.append(button);
      return button;
    });
    box.append(row);
    scrim.append(box);

    let closed = false;
    function close(value: T): void {
      if (closed) return;
      closed = true;
      document.removeEventListener("keydown", onKey, true);
      scrim.classList.remove("open");
      document.body.classList.remove("modal-open");
      window.setTimeout(() => scrim.remove(), 220);
      opener?.focus?.();
      resolve(value);
    }
    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(options.dismiss);
      } else if (event.key === "Tab") {
        const focusable = [...box.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href]")].filter((el) => !el.hasAttribute("disabled"));
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !box.contains(active))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (active === last || !box.contains(active))) { event.preventDefault(); first.focus(); }
      }
    }
    scrim.addEventListener("pointerdown", (event) => { if (event.target === scrim) close(options.dismiss); });
    document.addEventListener("keydown", onKey, true);
    document.body.append(scrim);
    document.body.classList.add("modal-open");
    options.onMount?.({ root: box, buttons });
    requestAnimationFrame(() => scrim.classList.add("open"));
    const primary = options.focus ?? Math.max(0, options.actions.findIndex((a) => a.kind === "primary"));
    buttons[primary]?.focus();
  });
}

export async function confirmDialog(options: {
  title: string;
  text: string;
  ok: string;
  cancel?: string;
  danger?: boolean;
}): Promise<boolean> {
  return openDialog<boolean>({
    title: options.title,
    body: options.text,
    actions: [
      { label: options.cancel ?? "Abbrechen", value: false },
      { label: options.ok, value: true, kind: options.danger ? "danger" : "primary" },
    ],
    dismiss: false,
    focus: options.danger ? 0 : 1,
  });
}

export function noticeDialog(title: string, text: string): Promise<void> {
  return openDialog<void>({ title, body: text, actions: [{ label: "OK", value: undefined, kind: "primary" }], dismiss: undefined });
}

let toastTimer = 0;
export function toast(text: string): void {
  let host = document.getElementById("toast");
  if (!host) {
    host = document.createElement("div");
    host.id = "toast";
    host.setAttribute("role", "status");
    document.body.append(host);
  }
  host.textContent = text;
  host.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => host!.classList.remove("show"), 2200);
}
