import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { focusPage } from "../app/shellBridge";
import { IS_MAC, isNavigationShortcut, sidebarShortcutLive } from "../app/sidebar";
import { navigate, SETTINGS_TABS, TOOLS_TABS, type Route } from "../app/ui";
import { useT } from "../i18n";
import { holdEnterRepeat, Sheet } from "./sheet";

export function PageFinder({ routes }: { routes: Route[] }) {
  const translate = useT();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !isNavigationShortcut(event, IS_MAC, "k")) return;
      if (!sidebarShortcutLive(event, document) || trigger.current?.closest("[inert]") || document.querySelector('.toolbar [aria-expanded="true"]')) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <button type="button" ref={trigger} className="finder-trigger" data-testid="finder-trigger" aria-haspopup="dialog" aria-keyshortcuts={IS_MAC ? "Meta+K" : "Control+K"} onClick={() => setOpen(true)}>
        <svg className="toolbar-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></svg>
        <span>{translate("shell.finder.title")}</span>
        <kbd aria-hidden="true" dir="ltr">{translate(IS_MAC ? "shell.finder.command" : "shell.finder.control")}</kbd>
      </button>
      {open && <FinderSheet routes={routes} close={() => setOpen(false)} />}
    </>
  );
}

function FinderSheet({ routes, close }: { routes: Route[]; close: () => void }) {
  const translate = useT();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listId = useId();
  const current = useRef<HTMLDivElement>(null);
  const pages: Route[] = [...routes, "settings", "tools", "notifications", "marketplace"];
  const results = [
    ...pages.map((route) => ({ id: route, title: translate(`routes.${route}`), group: "", go: () => navigate(route) })),
    ...SETTINGS_TABS.map((settingsTab) => ({ id: `settings-${settingsTab}`, title: translate(`settings.tabs.${settingsTab}`), group: translate("routes.settings"), go: () => navigate("settings", { settingsTab }) })),
    ...TOOLS_TABS.map((toolsTab) => ({ id: `tools-${toolsTab}`, title: translate(`tools.tabs.${toolsTab}`), group: translate("routes.tools"), go: () => navigate("tools", { toolsTab }) })),
  ];
  const fold = (text: string) => text.toLocaleLowerCase(translate.language.tag);
  const words = fold(query.trim()).split(/\s+/);
  const matches = results.filter(({ title, group }) => words.every((word) => fold(`${group} ${title}`).includes(word)));
  const activeIndex = Math.min(index, matches.length - 1);
  const active = matches[activeIndex];
  useEffect(() => {
    current.current?.scrollIntoView({ block: "nearest" });
  }, [active?.id, query]);

  function choose(result: (typeof results)[number]) {
    close();
    result.go();
    focusPage();
  }

  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (!active || event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return;
      holdEnterRepeat();
      choose(active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setIndex((activeIndex + step + matches.length) % matches.length);
    }
  }

  return (
    <Sheet title={translate("shell.finder.title")} width="small" testId="page-finder" onClose={close}>
      <div className="finder">
        <input data-autofocus="" role="combobox" aria-label={translate("shell.finder.title")} placeholder={translate("shell.finder.placeholder")}
          autoComplete="off" spellCheck={false} aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
          aria-activedescendant={active && `${listId}-${active.id}`} onKeyDown={onKey} value={query}
          onChange={(event) => { setQuery(event.target.value); setIndex(0); }} />
        <div id={listId} role="listbox" aria-label={translate("shell.finder.title")} className="finder-list">
          {matches.map((result) => (
            <div key={result.id} id={`${listId}-${result.id}`} role="option" aria-selected={result === active} ref={result === active ? current : null}
              onMouseDown={(event) => event.preventDefault()} onClick={() => choose(result)}>
              <span>{result.title}</span><span>{result.group}</span>
            </div>
          ))}
        </div>
        {!active && <p role="status">{translate("shell.finder.empty")}</p>}
      </div>
    </Sheet>
  );
}
