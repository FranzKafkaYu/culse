import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { HubState, SiteTheme, ThemeId } from "./types";
import { api, connectLiveStream, type LiveSocketStatus } from "./api";
import {
  applyTheme, effectiveMode, loadPref, nextMode, resolveTheme, savePref,
  storageDel, storageGet, storageSet, systemPrefersLight, type ThemePref
} from "./theme";
import {
  LANG_MARKS, LANG_NAMES, browserLang, lang, loadLangPref, resolveLang, saveLangPref, setLang, type Lang, type LangPref
} from "./i18n";
import { common } from "./i18n/common";
import { createTrail, recordState, resetTrail } from "./live";
import { holdLeave } from "./guard";
import { follow, hrefOf, navigate, useRoute, type Route } from "./router";
import { BoardView } from "./components/BoardView";
import { Icon, Logo } from "./components/Icon";
import { repaintAllSparks } from "./components/Spark";
import { Select, useLazyChunk, useThumb } from "./components/ui";

const PROJECT_URL = "https://github.com/FranzKafkaYu/culse";
/** Remembered so a signed-in reload paints the admin header straight away instead of growing it later. */
const ADMIN_HINT = "culse.admin";
/** A dropped live socket is only worth mentioning once it has stayed down this long. */
const LAG_MS = 2500;

const MODE_ICON: Record<SiteTheme, "auto" | "sun" | "moon"> = { auto: "auto", light: "sun", dark: "moon" };

const NAV: Array<{ key: "board" | "nodes" | "alerts" | "settings"; href: string }> = [
  { key: "board", href: "/" },
  { key: "nodes", href: "/admin/nodes" },
  { key: "alerts", href: "/admin/alerts" },
  { key: "settings", href: "/admin/settings" }
];

type HubBoot =
  | { kind: "booting"; adminHint: boolean; failed: boolean }
  | { kind: "ready"; hub: HubState };

type ConnPhase = "connecting" | "live" | "reconnecting" | "lagging";

function Nav({ route }: { route: Route }) {
  const box = useRef<HTMLElement>(null);
  const cur = route.kind === "admin" ? route.tab : route.kind === "edit" || route.kind === "add" ? "nodes" : "board";
  const live = useThumb(box, '[aria-current="page"]', `${cur}:${lang()}`);
  const t = common();
  return (
    <nav ref={box} class={`seg nav${live ? " live" : ""}`} aria-label={t.navLabel}>
      <i class="seg-th" aria-hidden="true" />
      {NAV.map((n) => (
        <a key={n.key} href={n.href} aria-current={cur === n.key ? "page" : undefined} onClick={follow}>{t.nav[n.key]}</a>
      ))}
    </nav>
  );
}

/** Language menu: follow the browser, or pin one language. Language names are written in themselves. */
function LangMenu({ pref, onPick }: { pref: LangPref; onPick: (p: LangPref) => void }) {
  const t = common();
  const options: Array<{ value: LangPref; label: string }> = [
    { value: "auto", label: t.langAuto },
    { value: "zh", label: LANG_NAMES.zh },
    { value: "en", label: LANG_NAMES.en }
  ];
  return (
    <Select
      label={t.langLabel}
      value={pref}
      options={options}
      onChange={onPick}
      trigger={{ class: "btn ghost sq lang-b", content: LANG_MARKS[lang()], tip: t.langLabel }}
    />
  );
}

const loadAdmin = () => import("./components/AdminView");
const loadDetail = () => import("./components/DetailView");
const loadLogin = () => import("./components/LoginView");

export function App() {
  const { route, isPop } = useRoute();
  const path = hrefOf(route);
  const [boot, setBoot] = useState<HubBoot>(() => ({
    kind: "booting",
    adminHint: storageGet(ADMIN_HINT) === "1",
    failed: false
  }));
  const [conn, setConn] = useState<ConnPhase>("connecting");
  const [session, setSession] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [pref, setPref] = useState<ThemePref>(loadPref);
  const [sysLight, setSysLight] = useState(systemPrefersLight);
  const [langPref, setLangPref] = useState<LangPref>(loadLangPref);
  const [sysLang, setSysLang] = useState<Lang>(browserLang);

  // Set before anything below renders, so the whole tree reads one language in this pass.
  const curLang = resolveLang(langPref, sysLang);
  setLang(curLang);

  const trail = useRef(createTrail()).current;
  const reqGen = useRef(0);
  const fetchAc = useRef<AbortController | null>(null);
  const skipNextFetch = useRef(false);
  const prevAdmin = useRef(false);
  const readyRef = useRef(false);
  const hiddenHub = useRef<HubState | null>(null);

  const accept = useCallback((st: HubState) => {
    // Drop hidden nodes from client trail immediately when leaving an admin session.
    if (prevAdmin.current && !st.is_admin) resetTrail(trail);
    prevAdmin.current = st.is_admin;
    recordState(trail, st);
    // Keep ring buffers fresh while hidden, but skip all Preact VDOM commits until the tab returns.
    if (document.hidden && readyRef.current) {
      hiddenHub.current = st;
      return;
    }
    hiddenHub.current = null;
    readyRef.current = true;
    setBoot({ kind: "ready", hub: st });
  }, [trail]);

  useEffect(() => {
    const onVis = () => {
      if (!document.hidden && hiddenHub.current) {
        const latest = hiddenHub.current;
        hiddenHub.current = null;
        setBoot({ kind: "ready", hub: latest });
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const refresh = useCallback(async () => {
    const gen = ++reqGen.current;
    fetchAc.current?.abort();
    const ac = new AbortController();
    fetchAc.current = ac;
    try {
      const st = await api.getState(ac.signal);
      if (gen === reqGen.current) accept(st);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (gen === reqGen.current) {
        setBoot((cur) => (cur.kind === "booting" ? { ...cur, failed: true } : cur));
      }
    }
  }, [accept]);

  // The live socket carries whatever the session cookie allowed when it opened, so signing in or out replaces it.
  useEffect(() => {
    if (skipNextFetch.current) {
      skipNextFetch.current = false;
    } else {
      void refresh();
    }
    const onWsStatus = (st: LiveSocketStatus) => {
      if (st === "open") setConn("live");
      else if (st === "connecting") setConn((c) => (c === "lagging" ? "lagging" : "connecting"));
      else setConn((c) => (c === "lagging" ? "lagging" : "reconnecting"));
    };
    const disconnect = connectLiveStream(accept, onWsStatus);
    return () => {
      disconnect();
      fetchAc.current?.abort();
    };
  }, [session, accept, refresh]);

  useEffect(() => {
    if (conn === "live" || conn === "lagging") return;
    const t = window.setTimeout(() => setConn("lagging"), LAG_MS);
    return () => clearTimeout(t);
  }, [conn]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const on = () => setSysLight(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  // "Browser default" keeps following the browser when its language list changes.
  useEffect(() => {
    const on = () => setSysLang(browserLang());
    window.addEventListener("languagechange", on);
    return () => window.removeEventListener("languagechange", on);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      if (e.key !== "/" || el?.tagName === "INPUT" || el?.tagName === "TEXTAREA") return;
      const box = document.getElementById("culse-search");
      if (box) { e.preventDefault(); box.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const hub = boot.kind === "ready" ? boot.hub : null;
  const isAdmin = boot.kind === "ready" ? boot.hub.is_admin : boot.adminHint;
  const adminRoute = route.kind === "admin" || route.kind === "edit" || route.kind === "add";

  const [adminChunk, retryAdmin] = useLazyChunk(!!hub?.is_admin && adminRoute, loadAdmin);
  const [detailChunk, retryDetail] = useLazyChunk(!!hub && route.kind === "detail", loadDetail);
  const [loginChunk, retryLogin] = useLazyChunk(!!hub && route.kind === "login" && !hub.is_admin, loadLogin);

  // The tab names the node on its detail page, the site everywhere else
  const siteTitle = hub?.site.title || "";
  const nodeName = route.kind === "detail" ? hub?.nodes.find((n) => n.id === route.nodeId)?.name || "" : "";
  useEffect(() => {
    if (!siteTitle) return;
    document.title = nodeName ? `${nodeName} · ${siteTitle}` : siteTitle;
  }, [siteTitle, nodeName]);

  // Preserve scroll position on browser back/forward; reset to top on forward clicks.
  useEffect(() => {
    if (!isPop) window.scrollTo(0, 0);
  }, [path, isPop]);

  useEffect(() => {
    if (!hub) return;
    if (hub.is_admin) storageSet(ADMIN_HINT, "1");
    else storageDel(ADMIN_HINT);
    if (adminRoute && !hub.is_admin) navigate("/login", true);
    else if (route.kind === "login" && hub.is_admin) navigate("/admin/nodes", true);
  }, [hub?.is_admin, adminRoute, route.kind]);

  const mode = effectiveMode(pref, hub?.site.theme);
  const theme: ThemeId = hub || pref !== "site"
    ? resolveTheme(mode, sysLight)
    : ((document.documentElement.dataset.theme as ThemeId | undefined) || "dark");

  // Layout effect so canvas children read the new tokens in their passive effects & immediately repaint.
  useLayoutEffect(() => {
    if (hub || pref !== "site") {
      applyTheme(theme);
      repaintAllSparks();
    }
  }, [theme, !!hub, pref]);

  const cycleTheme = () => {
    const next = nextMode(mode);
    setPref(next);
    savePref(next);
  };

  const pickLang = (p: LangPref) => {
    setLangPref(p);
    saveLangPref(p);
  };

  const t = common();

  const signIn = async (username: string, password: string) => {
    await api.login(username, password);
    const gen = ++reqGen.current;
    fetchAc.current?.abort();
    const st = await api.getState();
    if (gen === reqGen.current) accept(st);
    skipNextFetch.current = true;
    setSession((n) => n + 1);
    navigate("/admin/nodes", true);
  };

  const signOut = async () => {
    if (signingOut) return;
    // A sheet with unsaved changes asks first; "discard" on it comes back here
    if (holdLeave(() => void signOut())) return;
    setSigningOut(true);
    try {
      await api.logout().catch(() => {});
      resetTrail(trail);
      const gen = ++reqGen.current;
      fetchAc.current?.abort();
      const st = await api.getState().catch(() => null);
      if (st && gen === reqGen.current) {
        accept(st);
        skipNextFetch.current = true;
      }
      setSession((n) => n + 1);
      navigate("/");
    } finally {
      setSigningOut(false);
    }
  };

  const lagging = conn === "lagging";

  const chunkFail = (msg: string, retry: () => void) => (
    <div class="empty">
      <p>{msg}</p>
      <button type="button" class="btn sm" onClick={retry}>{t.retry}</button>
    </div>
  );

  let page = null;
  if (hub) {
    if (route.kind === "board") page = <BoardView hub={hub} theme={theme} trail={trail} />;
    else if (route.kind === "detail") {
      page = detailChunk.kind === "ready"
        ? <detailChunk.mod.DetailView hub={hub} theme={theme} trail={trail} nodeId={route.nodeId} />
        : detailChunk.kind === "failed" ? chunkFail(t.chunkDetail, retryDetail) : <div class="ph" />;
    } else if (route.kind === "login") {
      page = hub.is_admin ? <div class="ph" />
        : loginChunk.kind === "ready" ? <loginChunk.mod.LoginView onSignIn={signIn} />
        : loginChunk.kind === "failed" ? chunkFail(t.chunkLogin, retryLogin) : <div class="ph" />;
    } else if (!hub.is_admin) page = <div class="ph" />;
    else if (adminChunk.kind === "ready") page = <adminChunk.mod.AdminView hub={hub} route={route} wsLive={conn === "live"} onRefresh={refresh} />;
    else if (adminChunk.kind === "failed") page = chunkFail(t.chunkAdmin, retryAdmin);
    else page = <div class="ph" />;
  }

  return (
    <div class="wrap">
      <header class="hd">
        <a class="brand" href="/" onClick={follow}>
          <Logo live={!lagging} />
          <span class="brand-t">{hub?.site.title || "culse"}</span>
        </a>

        <div class="hd-r">
          {isAdmin ? <Nav route={route} /> : null}
          <button type="button" class="btn ghost sq" data-tip={t.themeTip(t.mode[mode])} data-tip-align="end" aria-label={t.themeAria(t.mode[mode])} onClick={cycleTheme}>
            <Icon name={MODE_ICON[mode]} size={16} />
          </button>
          <LangMenu pref={langPref} onPick={pickLang} />
          {isAdmin ? (
            <button type="button" class="btn ghost" disabled={signingOut} onClick={signOut}><Icon name="logout" size={15} />{t.signOut}</button>
          ) : (
            <a class="btn ghost" href="/login" aria-current={route.kind === "login" ? "page" : undefined} onClick={follow}>
              <Icon name="login" size={15} />{t.signIn}
            </a>
          )}
        </div>
      </header>

      <main>
        {boot.kind === "ready" ? (
          <div class="pg" key={path}>{page}</div>
        ) : (
          <div class="empty wait">
            {boot.failed ? (
              <>
                <p>{t.hubDown}</p>
                <button type="button" class="btn sm" onClick={() => void refresh()}>{t.retryNow}</button>
              </>
            ) : t.hubConnecting}
          </div>
        )}
      </main>

      <footer class="foot">
        <span class="pw">
          <span>Powered by</span>
          <a href={PROJECT_URL} target="_blank" rel="noreferrer"><Logo size={14} /><span>culse</span></a>
          {adminRoute && hub?.is_admin && hub.version ? <span>v{hub.version}</span> : null}
        </span>
        <span class="lag" role="status" aria-live="polite">
          {lagging ? <><i />{t.lagging}</> : null}
        </span>
      </footer>
    </div>
  );
}
