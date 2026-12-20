import { useEffect, useRef, useState } from "preact/hooks";
import type { AlertChannels, BillCycle, BillingMode, Currency, HubState, NodeState, PingTarget, SiteTheme } from "../types";
import type { Route } from "../router";
import { follow, navigate } from "../router";
import { ApiError, api } from "../api";
import { fmtBytes } from "../format";
import { LIMITS, clipBytes, fieldsOf, limited, nodeMatches, normNum, parseIntRange, parseOptNonNeg, quotaGib, sameValues, snapshotOf, type NodeFields } from "../form";
import { byRank } from "./BoardView";
import { Icon } from "./Icon";
import { ActionButton, PasswordInput, Seg, Select, useAction, type Action } from "./ui";
import { ActionNote, ArmedButton, Cell, CopyButton, CopyIcon, DateField, Field, Fold, Sec, SheetNote, Switch, useLeaveGuard } from "./admin-ui";
import { admin } from "../i18n/admin";
import { board } from "../i18n/board";
import { common } from "../i18n/common";

interface AdminViewProps {
  hub: HubState;
  route: Route;
  wsLive: boolean;
  onRefresh: () => Promise<unknown>;
}

type InputEv = Event & { currentTarget: HTMLInputElement };
const val = (set: (v: string) => void) => (e: InputEv) => set(e.currentTarget.value);

/** How often the hub is asked for the outcome of a test, and how long a test may take (the hub gives up on a channel sooner). */
const TEST_POLL_MS = 500;
const TEST_WAIT_MS = 45_000;

const GIB = 1024 ** 3;
const gib = (bytes = 0) => (bytes / GIB).toFixed(3);
const CURRENCIES: Array<{ value: Currency; label: string }> = (["USD", "CNY", "EUR", "GBP", "JPY"] as Currency[]).map((c) => ({ value: c, label: c }));
const CYCLE_KEYS: BillCycle[] = ["month", "quarter", "halfyear", "year", "2year", "3year", "once"];
const UNITS: Array<{ value: "GiB" | "TiB"; label: string }> = [{ value: "GiB", label: "GiB" }, { value: "TiB", label: "TiB" }];
const MODE_KEYS: BillingMode[] = ["both", "max", "outbound"];

/** The first failure among several actions that share one note. */
const firstFailure = (...actions: Action[]): string => actions.find((a) => a.phase === "failed")?.message ?? "";

const BackToNodes = () => (
  <a class="bk" href="/admin/nodes" aria-label={admin().backToNodes} data-tip={common().nav.nodes} onClick={follow}><Icon name="back" size={16} /></a>
);

/* -------------------------------------------------------------- node editor */

function NodeEditor({ node, onRefresh, onIssued, suspended }: {
  node: NodeState | null;
  onRefresh: () => Promise<unknown>;
  /** a token was issued (a new node, or a reissue): the install step follows; label is what it calls the node */
  onIssued: (token: string, label: string) => void;
  /** the install step is on screen over this editor: its unsaved edits are kept but hold nobody back */
  suspended?: boolean;
}) {
  const isNew = node === null;
  const init = fieldsOf(node);

  const [id, setId] = useState(init.id);
  const [name, setName] = useState(init.name);
  const [priority, setPriority] = useState(init.priority);
  const [hidden, setHidden] = useState(init.hidden);
  const [pubRemark, setPubRemark] = useState(init.pubRemark);
  const [privRemark, setPrivRemark] = useState(init.privRemark);

  const [price, setPrice] = useState(init.price);
  const [currency, setCurrency] = useState<Currency>(init.currency);
  const [cycle, setCycle] = useState<BillCycle>(init.cycle);
  const [expires, setExpires] = useState(init.expires);
  const [dateValid, setDateValid] = useState(true);
  const [autoRenew, setAutoRenew] = useState(init.autoRenew);

  const [quota, setQuota] = useState(init.quota);
  const [quotaUnit, setQuotaUnit] = useState<"GiB" | "TiB">(init.quotaUnit);
  const [resetDay, setResetDay] = useState(init.resetDay);
  const [mode, setMode] = useState<BillingMode>(init.mode);

  const [fixTx, setFixTx] = useState(gib(node?.cycle_tx_bytes));
  const [fixRx, setFixRx] = useState(gib(node?.cycle_rx_bytes));
  const [fixTotalTx, setFixTotalTx] = useState(gib(node?.total_tx_bytes));
  const [fixTotalRx, setFixTotalRx] = useState(gib(node?.total_rx_bytes));
  const [fixDirty, setFixDirty] = useState(false);

  const save = useAction();
  const fix = useAction();
  const del = useAction();
  const reissue = useAction();
  const [armedHint, setArmedHint] = useState("");

  const nid = id.trim();
  // A new node may leave its ID blank: the hub then makes one up. An ID it refused as taken stays marked until edited.
  const idOk = nid === "" ? isNew : /^[A-Za-z0-9-]{1,31}$/.test(nid);
  const [takenId, setTakenId] = useState<string | null>(null);
  const dayNum = parseIntRange(resetDay, 1, 28);
  const priceNum = parseOptNonNeg(price);
  const quotaNum = quotaGib(quota, quotaUnit);
  const rankNum = priority.trim() === "" ? 0 : parseIntRange(priority, -9999, 9999);
  const rankTypingSign = priority.trim() === "-";
  const failed = save.phase === "failed";

  // Unsaved changes: what the form would save now against what the saved node would fill in. A new node
  // is measured against the blank form, and its button is never quiet: adding needs nothing typed.
  const cur: NodeFields = { id, name, priority, hidden, pubRemark, privRemark, price, currency, cycle, expires, autoRenew, quota, quotaUnit, resetDay, mode };
  const base = fieldsOf(node);
  const dirty = !sameValues(snapshotOf(cur), snapshotOf(base)) || (isNew && id.trim() !== "");
  const guard = useLeaveGuard(dirty && !suspended);

  const doSave = (): Promise<boolean> => {
    if (save.phase === "busy" || del.phase === "busy") return Promise.resolve(false);
    del.reset();
    const bad = (m: () => string) => { save.fail(m); return Promise.resolve(false); };
    if (!idOk) return bad(() => admin().editor.errId);
    if (rankNum === null) return bad(() => common().errors.invalid_priority);
    if (priceNum === null) return bad(() => admin().editor.errPrice);
    if (!dateValid) return bad(() => admin().editor.errDate);
    if (quotaNum === null) return bad(() => admin().editor.errQuota);
    if (dayNum === null) return bad(() => admin().editor.errResetDay);
    return save.run(async () => {
      const res = await api.upsertNode({
        ...(isNew ? { create: true } : {}),
        id: nid,
        name: name.trim() || nid,
        priority: rankNum,
        hidden,
        public_remark: pubRemark.trim(),
        private_remark: privRemark.trim(),
        price: priceNum,
        currency,
        bill_cycle: cycle,
        expires_at: expires,
        auto_renew: autoRenew,
        traffic_quota_gb: quotaNum,
        reset_day: dayNum,
        billing_mode: mode
      }).catch((err: unknown) => {
        if (err instanceof ApiError && err.code === "id_taken") setTakenId(nid);
        throw err;
      });
      await onRefresh();
      if (isNew && res.token) onIssued(res.token, name.trim() || res.id);
    });
  };

  const submit = (e: Event) => {
    e.preventDefault();
    if (!isNew && !dirty) return;
    void guard.saveThenLeave(doSave);
  };

  const writeTraffic = () => {
    const tx = parseOptNonNeg(fixTx);
    const rx = parseOptNonNeg(fixRx);
    const totalTx = parseOptNonNeg(fixTotalTx);
    const totalRx = parseOptNonNeg(fixTotalRx);
    if (tx === null || rx === null || totalTx === null || totalRx === null) {
      fix.fail(() => admin().editor.errFixAll);
      return;
    }
    if (totalTx < tx || totalRx < rx) { fix.fail(() => admin().editor.errFixTotal); return; }
    void fix.run(async () => {
      await api.correctTraffic(node!.id, { tx: tx * GIB, rx: rx * GIB, totalTx: totalTx * GIB, totalRx: totalRx * GIB });
      setFixDirty(false);
      await onRefresh();
    });
  };

  const syncTrafficOnOpen = (open: boolean) => {
    if (!open || fixDirty || !node) return;
    setFixTx(gib(node.cycle_tx_bytes));
    setFixRx(gib(node.cycle_rx_bytes));
    setFixTotalTx(gib(node.total_tx_bytes));
    setFixTotalRx(gib(node.total_rx_bytes));
  };

  const gibInput = (label: string, v: string, set: (s: string) => void) => (
    <Cell label={label}>
      <div class="combo">
        <input
          class="input mono"
          aria-label={label}
          inputMode="decimal"
          value={v}
          onInput={(e) => { set(e.currentTarget.value); setFixDirty(true); }}
        />
        <span class="unit">GiB</span>
      </div>
    </Cell>
  );

  const A = admin();
  const t = A.editor;
  const c = common();

  return (
    <>
      <div class="ph">
        <BackToNodes />
        <h1>{isNew ? t.addNode : node.name}</h1>
        {isNew ? null : (
          <div class="r">
            <a class="btn" href={`/node/${encodeURIComponent(node.id)}`} onClick={follow}>{t.viewDetail}</a>
          </div>
        )}
      </div>

      <form class="pane sheet" noValidate onSubmit={submit}>
        <Sec title={t.basic}>
          <div class="fg">
            <Field label={t.nodeId} hint={isNew ? t.nodeIdHint : undefined}>
              <input
                class="input mono"
                disabled={!isNew}
                aria-invalid={failed && (!idOk || (takenId !== null && takenId === nid))}
                maxLength={31}
                spellcheck={false}
                value={id}
                onInput={val(setId)}
                placeholder={isNew ? t.nodeIdAuto : undefined}
              />
            </Field>
            <Field label={t.name}>
              <input class="input" autoFocus={isNew} value={name} {...limited(setName, LIMITS.nodeName)} placeholder="Hong Kong · HKT" />
            </Field>
            <Field label={t.priority} hint={t.priorityHint}>
              <input class="input mono" inputMode="numeric" maxLength={5} aria-invalid={rankNum === null && (!rankTypingSign || failed)} value={priority} onInput={val(setPriority)} placeholder="0" />
            </Field>
            <Cell label={t.visibility}>
              <Seg label={t.visibility} value={hidden ? "hidden" : "public"} options={[{ value: "public", label: A.visPublic }, { value: "hidden", label: A.visHidden }]} onChange={(v) => setHidden(v === "hidden")} />
            </Cell>
            <Field label={t.publicNote} w={2}>
              <input class="input" value={pubRemark} {...limited(setPubRemark, LIMITS.remark)} />
            </Field>
            <Field label={t.privateNote} w={2}>
              <input class="input" value={privRemark} {...limited(setPrivRemark, LIMITS.remark)} />
            </Field>
          </div>
        </Sec>

        <Sec title={t.billing}>
          <div class="fg">
            <Cell label={t.price}>
              <div class="combo">
                <input class="input mono" aria-label={t.price} inputMode="decimal" aria-invalid={priceNum === null} value={price} onInput={val(setPrice)} placeholder={c.free} />
                <Select label={t.currency} value={currency} options={CURRENCIES} onChange={setCurrency} />
              </div>
            </Cell>
            <Cell label={t.cycle}>
              <Select label={t.cycle} value={cycle} options={CYCLE_KEYS.map((k) => ({ value: k, label: A.cycles[k] }))} onChange={setCycle} />
            </Cell>
            <Cell label={t.expires}>
              <DateField label={t.expires} value={expires} onChange={setExpires} onValidityChange={setDateValid} placeholder={c.noExpiry} />
            </Cell>
            <Cell label={t.autoRenew}>
              <div class="ctl"><Switch label={t.autoRenew} checked={autoRenew} onChange={setAutoRenew} /></div>
            </Cell>
          </div>
        </Sec>

        <Sec title={t.traffic}>
          <div class="fg">
            <Cell label={t.quota}>
              <div class="combo">
                <input class="input mono" aria-label={t.quota} inputMode="decimal" aria-invalid={quotaNum === null} value={quota} onInput={val(setQuota)} placeholder={t.unlimited} />
                <Select label={t.unit} value={quotaUnit} options={UNITS} onChange={setQuotaUnit} />
              </div>
            </Cell>
            <Field label={t.resetDay}>
              <input class="input mono" inputMode="numeric" aria-invalid={dayNum === null && (resetDay.trim() !== "" || failed)} value={resetDay} onInput={val(setResetDay)} />
            </Field>
            <Cell label={t.mode} w={2}>
              <Seg label={t.mode} value={mode} options={MODE_KEYS.map((k) => ({ value: k, label: c.billMode[k] }))} onChange={setMode} />
            </Cell>
          </div>

          {!isNew ? (
            <Fold title={t.fix} onToggle={syncTrafficOnOpen}>
              <div class="fg">
                {gibInput(t.fixTx, fixTx, setFixTx)}
                {gibInput(t.fixRx, fixRx, setFixRx)}
                {gibInput(t.fixTotalTx, fixTotalTx, setFixTotalTx)}
                {gibInput(t.fixTotalRx, fixTotalRx, setFixTotalRx)}
              </div>
              <div class="fold-f">
                <ActionButton action={fix} done={t.written} onClick={writeTraffic}>{t.write}</ActionButton>
                <ActionNote action={fix} />
              </div>
            </Fold>
          ) : null}
        </Sec>

        <div class="sheet-f">
          {!isNew ? (
            <div class="arm-g">
              <ArmedButton
                label={t.deleteNode}
                confirm={t.confirmDelete}
                onEngage={(on) => setArmedHint((h) => (on ? t.deleteHint : h === t.deleteHint ? "" : h))}
                disabled={save.phase === "busy" || reissue.phase === "busy"}
                onConfirm={() => {
                  save.reset();
                  reissue.reset();
                  return del.run(async () => {
                    await api.deleteNode(node.id);
                    // Leave the editor immediately before a racing WS frame removes the node and flashes "not found".
                    navigate("/admin/nodes", true);
                    void onRefresh();
                  });
                }}
              />
              <ArmedButton
                label={t.reissue}
                confirm={t.confirmReissue}
                onEngage={(on) => setArmedHint((h) => (on ? t.reissueHint : h === t.reissueHint ? "" : h))}
                disabled={save.phase === "busy" || del.phase === "busy"}
                onConfirm={() => {
                  save.reset();
                  del.reset();
                  return reissue.run(async () => {
                    const res = await api.reissueToken(node.id);
                    onIssued(res.token, node.name);
                  });
                }}
              />
            </div>
          ) : null}
          <SheetNote failure={firstFailure(save, del, reissue)} held={guard.held} hint={armedHint} />
          {guard.held ? <button type="button" class="btn discard" onClick={guard.discard}>{A.discard}</button> : null}
          <ActionButton action={save} type="submit" class="btn primary" quiet={!isNew && !dirty} disabled={del.phase === "busy"} done={isNew ? A.added : A.saved}>{isNew ? A.add : A.save}</ActionButton>
        </div>
      </form>
    </>
  );
}

/* ------------------------------------------------- install step after adding */

type AddStep =
  | { kind: "form" }
  | { kind: "issued"; label: string; token: string; copied: boolean };

function Install({ label, token, copied, onCopy, onDone }: {
  label: string;
  token: string;
  copied: boolean;
  onCopy: () => void;
  /** where "done" goes when it is not the node list: back to the editor the token was issued from */
  onDone?: () => void;
}) {
  const [init, setInit] = useState<"systemd" | "openrc">("systemd");
  const pre = useRef<HTMLPreElement>(null);
  const hubUrl = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/agent`;
  const lines = [
    "curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/master/packaging/install.sh | sh -s --",
    `--hub ${hubUrl}`,
    `--token ${token}`,
    `--init ${init}`
  ];

  // Guard against accidental tab refresh before copying the one-time token.
  useEffect(() => {
    if (copied) return;
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [copied]);

  const t = admin().install;

  return (
    <>
      <div class="ph"><h1>{t.title(label)}</h1></div>
      <div class="pane sheet">
        <Sec title={t.system} list>
          <Seg
            label={t.system}
            value={init}
            onChange={setInit}
            options={[{ value: "systemd", label: "Debian · systemd" }, { value: "openrc", label: "Alpine · OpenRC" }]}
          />
        </Sec>
        <Sec title={t.command} list>
          <pre ref={pre} class="codebox">{lines.join(" \\\n  ")}</pre>
          <p class="once">{t.once}</p>
        </Sec>
        <div class="sheet-f">
          <span class="note" aria-hidden="true" />
          <CopyButton text={lines.join(" ")} target={pre} onCopy={onCopy} />
          {onDone
            ? <button type="button" class="btn primary" onClick={onDone}>{t.done}</button>
            : <a class="btn primary" href="/admin/nodes" onClick={follow}>{t.done}</a>}
        </div>
      </div>
    </>
  );
}

function AddFlow({ onRefresh }: { onRefresh: () => Promise<unknown> }) {
  const [step, setStep] = useState<AddStep>({ kind: "form" });
  return step.kind === "issued"
    ? <Install label={step.label} token={step.token} copied={step.copied} onCopy={() => setStep((s) => (s.kind === "issued" ? { ...s, copied: true } : s))} />
    : <NodeEditor node={null} onRefresh={onRefresh} onIssued={(token, label) => { setStep({ kind: "issued", label, token, copied: false }); window.scrollTo(0, 0); }} />;
}

/**
 * Editing a node. A reissued token is shown on the install step in place of the editor, which stays
 * mounted behind it, so edits not yet saved are still there when "done" returns to it.
 */
function EditFlow({ node, onRefresh }: { node: NodeState; onRefresh: () => Promise<unknown> }) {
  const [step, setStep] = useState<AddStep>({ kind: "form" });
  const issued = step.kind === "issued";
  return (
    <>
      <div hidden={issued}>
        <NodeEditor node={node} onRefresh={onRefresh} suspended={issued} onIssued={(token, label) => { setStep({ kind: "issued", label, token, copied: false }); window.scrollTo(0, 0); }} />
      </div>
      {step.kind === "issued" ? (
        <Install
          label={step.label}
          token={step.token}
          copied={step.copied}
          onCopy={() => setStep((s) => (s.kind === "issued" ? { ...s, copied: true } : s))}
          onDone={() => setStep({ kind: "form" })}
        />
      ) : null}
    </>
  );
}

/* -------------------------------------------------------------------- nodes */

/** A click on the row itself opens the editor; clicks on its own links and buttons, or ending a text selection, do not. */
const openRow = (id: string) => (e: MouseEvent) => {
  if ((e.target as Element).closest("a, button, input")) return;
  if (window.getSelection()?.toString()) return;
  navigate(`/admin/nodes/${encodeURIComponent(id)}`);
};

function NodesAdmin({ hub }: { hub: HubState }) {
  const A = admin();
  const c = common();
  const [query, setQuery] = useState("");
  const rows = [...hub.nodes].sort(byRank).filter((n) => nodeMatches(n, query));
  return (
    <>
      <div class="ph">
        <h1>{c.nav.nodes}<span class="num">{hub.nodes.length}</span></h1>
        <div class="r">
          {hub.nodes.length > 0 ? (
            <label class="search">
              <Icon name="search" size={14} />
              <input
                id="culse-search"
                class="input"
                type="text"
                placeholder={board().search}
                aria-label={board().searchLabel}
                value={query}
                onInput={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); e.currentTarget.blur(); } }}
              />
              {query ? null : <kbd>/</kbd>}
            </label>
          ) : null}
          <a class="btn primary" href="/admin/add" onClick={follow}><Icon name="plus" size={14} />{A.editor.addNode}</a>
        </div>
      </div>

      {hub.nodes.length === 0 ? (
        <div class="empty">{A.nodes.empty}</div>
      ) : rows.length === 0 ? (
        <div class="empty">{board().none}</div>
      ) : (
        <div class="tbl stack">
          <table>
            <thead>
              <tr>
                <th>{c.nav.nodes}</th>
                <th>IP</th>
                <th>Agent</th>
                <th class="r" />
              </tr>
            </thead>
            <tbody>
              {rows.map((n) => (
                <tr key={n.id} onClick={openRow(n.id)}>
                  <td class="c-name">
                    <div class="nm">
                      <span class={`sd${n.online ? "" : " off"}`} role="img" aria-label={n.online ? c.online : c.offline} />
                      {n.region ? <span class="tag">{n.region}</span> : null}
                      <div class="nm-t">
                        <div class="nm-n">{n.name}</div>
                        <div class="sub">{n.id}</div>
                      </div>
                    </div>
                  </td>
                  <td class="ips">
                    {n.ip4 || n.ip6 ? (
                      <>
                        {n.ip4 ? <div class="ip"><span>{n.ip4}</span><CopyIcon text={n.ip4} label="IPv4" /></div> : null}
                        {n.ip6 ? <div class="ip"><span>{n.ip6}</span><CopyIcon text={n.ip6} label="IPv6" /></div> : null}
                      </>
                    ) : <span class="i3">{A.nodes.neverConnected}</span>}
                  </td>
                  <td class="ver">{n.agent_version ? `v${n.agent_version}` : <span class="i3">—</span>}</td>
                  <td class="r c-act">
                    <a class="btn" href={`/admin/nodes/${encodeURIComponent(n.id)}`} onClick={follow}>{c.edit}</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------ TCPing targets */

function PingTargets({ hub, onRefresh }: { hub: HubState; onRefresh: () => Promise<unknown> }) {
  const [pName, setPName] = useState("");
  const [pHost, setPHost] = useState("");
  const [pPort, setPPort] = useState("443");
  const [pIv, setPIv] = useState("30");
  const [editId, setEditId] = useState<number | null>(null);
  const [eName, setEName] = useState("");
  const [eHost, setEHost] = useState("");
  const [ePort, setEPort] = useState("443");
  const [eIv, setEIv] = useState("30");

  const add = useAction();
  const edit = useAction();
  const rm = useAction();

  // Serialise all TCPing target list writes so concurrent edit/add/delete never races.
  const targetsBusy = add.phase === "busy" || edit.phase === "busy" || rm.phase === "busy";

  const targetIdsKey = hub.ping_targets.map((x) => x.id).join(",");
  useEffect(() => {
    if (editId !== null && !hub.ping_targets.some((x) => x.id === editId)) {
      setEditId(null);
      edit.reset();
    }
  }, [editId, targetIdsKey]);

  const putTargets = async (next: unknown[]) => {
    await api.savePings(next as Array<Record<string, unknown>>);
    await onRefresh();
  };

  const startEdit = (t: PingTarget) => {
    if (targetsBusy) return;
    add.reset();
    edit.reset();
    rm.reset();
    setEditId(t.id);
    setEName(t.name);
    setEHost(t.host || "");
    setEPort(String(t.port ?? 443));
    setEIv(String(t.interval_sec ?? 30));
  };

  const cancelEdit = () => {
    if (edit.phase === "busy") return;
    edit.reset();
    setEditId(null);
  };

  const parseTargetInput = (hRaw: string, pRaw: string, ivRaw: string, act: Action) => {
    const host = hRaw.trim();
    const port = parseIntRange(pRaw, 1, 65535);
    const iv = parseIntRange(ivRaw, 5, 86400);
    if (!host) { act.fail(() => admin().targets.errHost); return null; }
    if (port === null) { act.fail(() => admin().targets.errPort); return null; }
    if (iv === null) { act.fail(() => admin().targets.errInterval); return null; }
    return { host, port, iv };
  };

  const saveEdit = (e: Event) => {
    e.preventDefault();
    if (targetsBusy || editId === null) return;
    add.reset();
    rm.reset();
    const parsed = parseTargetInput(eHost, ePort, eIv, edit);
    if (!parsed) return;
    const id = editId;
    const next = hub.ping_targets.map((x) =>
      x.id === id
        ? { ...x, id: x.id, name: eName.trim() || clipBytes(parsed.host, LIMITS.targetName), host: parsed.host, port: parsed.port, interval_sec: parsed.iv, enabled: x.enabled ?? true }
        : x
    );
    void edit.run(() => putTargets(next)).then((ok) => {
      if (ok) setEditId(null);
    });
  };

  const addTarget = (e: Event) => {
    e.preventDefault();
    if (targetsBusy) return;
    edit.reset();
    rm.reset();
    const parsed = parseTargetInput(pHost, pPort, pIv, add);
    if (!parsed) return;
    const maxId = hub.ping_targets.reduce((m, x) => Math.max(m, x.id), 0);
    void add.run(() => putTargets([...hub.ping_targets, { id: maxId + 1, name: pName.trim() || clipBytes(parsed.host, LIMITS.targetName), host: parsed.host, port: parsed.port, interval_sec: parsed.iv, enabled: true }]))
      .then((ok) => { if (ok) { setPName(""); setPHost(""); } });
  };

  const listFailure = firstFailure(add, edit, rm);
  const editFailed = edit.phase === "failed";
  const ePortOk = parseIntRange(ePort, 1, 65535) !== null;
  const eIvOk = parseIntRange(eIv, 5, 86400) !== null;
  const A = admin();
  const T = A.targets;

  return (
    <Sec title={T.title} list>
      {/* One grid for the head, every row, the row being edited and the new row: a value and the
          input that replaces it share a box, so editing changes no height, edge or column. */}
      <div class="tg">
        <div class="tg-r tg-h" aria-hidden="true">
          <span>{T.name}</span><span>{T.host}</span><span>{T.port}</span><span>{T.interval}</span><span />
        </div>
        {hub.ping_targets.map((t) =>
          editId === t.id ? (
            <form
              key={t.id}
              class="tg-r tg-f"
              noValidate
              onSubmit={saveEdit}
              onKeyDown={(e) => { if (e.key === "Escape") cancelEdit(); }}
            >
              <input class="input n" aria-label={T.name} autoFocus value={eName} {...limited(setEName, LIMITS.targetName)} placeholder={T.namePh} />
              <input class="input mono h" aria-label={T.host} spellcheck={false} aria-invalid={editFailed && !eHost.trim()} value={eHost} {...limited(setEHost, LIMITS.host)} placeholder="ct.example.com" />
              <input class="input mono p" aria-label={T.port} inputMode="numeric" maxLength={5} aria-invalid={editFailed && !ePortOk} value={ePort} onInput={val(setEPort)} />
              <div class="combo i">
                <input class="input mono" aria-label={T.intervalLabel} inputMode="numeric" aria-invalid={editFailed && !eIvOk} value={eIv} onInput={val(setEIv)} />
                <span class="unit">{T.sec}</span>
              </div>
              <div class="tg-a">
                <button type="submit" class="btn primary" aria-busy={edit.phase === "busy"} disabled={targetsBusy}>{A.save}</button>
                <button type="button" class="btn" disabled={targetsBusy} onClick={cancelEdit}>{A.cancel}</button>
              </div>
            </form>
          ) : (
            <div key={t.id} class="tg-r">
              <span class="tg-v n">{t.name}</span>
              <span class="tg-v h">{t.host}</span>
              <span class="tg-v p">{t.port}</span>
              <span class="tg-v i">{T.secN(t.interval_sec ?? 30)}</span>
              <div class="tg-a">
                <button type="button" class="btn" disabled={targetsBusy} onClick={() => startEdit(t)}>{common().edit}</button>
                <ArmedButton
                  label={A.remove}
                  confirm={A.confirm}
                  disabled={targetsBusy}
                  onConfirm={() => {
                    add.reset();
                    edit.reset();
                    return rm.run(() => putTargets(hub.ping_targets.filter((x) => x.id !== t.id)));
                  }}
                />
              </div>
            </div>
          )
        )}
        {hub.ping_targets.length < 8 ? (
          <form class="tg-r tg-f tg-new" noValidate onSubmit={addTarget}>
            <input class="input n" aria-label={T.name} value={pName} {...limited(setPName, LIMITS.targetName)} placeholder={T.namePh} />
            <input class="input mono h" aria-label={T.host} spellcheck={false} value={pHost} {...limited(setPHost, LIMITS.host)} placeholder="ct.example.com" />
            <input class="input mono p" aria-label={T.port} inputMode="numeric" maxLength={5} value={pPort} onInput={val(setPPort)} />
            <div class="combo i">
              <input class="input mono" aria-label={T.intervalLabel} inputMode="numeric" value={pIv} onInput={val(setPIv)} />
              <span class="unit">{T.sec}</span>
            </div>
            <div class="tg-a">
              <ActionButton action={add} type="submit" disabled={targetsBusy} done={A.added}><Icon name="plus" size={14} />{A.add}</ActionButton>
            </div>
          </form>
        ) : null}
      </div>
      {listFailure ? <p class="sec-e" role="alert">{listFailure}</p> : null}
    </Sec>
  );
}

/* ------------------------------------------------------------------- alerts */

function AlertsAdmin({ hub, onRefresh }: { hub: HubState; onRefresh: () => Promise<unknown> }) {
  const [tgToken, setTgToken] = useState("");
  const [tgChat, setTgChat] = useState(hub.site.telegram_chat_id || "");
  const [whUrl, setWhUrl] = useState(hub.site.webhook_url || "");
  const [whSecret, setWhSecret] = useState("");
  const [offline, setOffline] = useState(String(hub.site.offline_grace_sec ?? 90));
  const [trafficPct, setTrafficPct] = useState(String(hub.site.traffic_warn_pct ?? 85));
  const [expiryDays, setExpiryDays] = useState(String(hub.site.expiry_warn_days ?? 7));

  const save = useAction();
  const test = useAction();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /** Waits until the hub has finished the test it runs; throws the code it failed with. */
  const settled = async () => {
    const end = Date.now() + TEST_WAIT_MS;
    while (alive.current) {
      const res = (await api.getState()).site.alert_test;
      if (!res || res.state === "ok" || res.state === "idle") break;
      if (res.state === "error") { void onRefresh(); throw new Error(res.error || "telegram_failed"); }
      if (Date.now() > end) throw new Error("test_timeout");
      await new Promise((r) => setTimeout(r, TEST_POLL_MS));
    }
    void onRefresh();
  };

  // A test already running when the page opens (or started from another tab) is followed to its end
  useEffect(() => {
    if (hub.site.alert_test?.state === "running") void test.run(settled);
  }, []);

  /** Sends a test with what the form holds now, saved or not; nothing is saved by it. */
  const sendTest = () => {
    if (test.phase === "busy") return;
    save.reset();
    const channels: AlertChannels = {};
    const put = (k: keyof AlertChannels, v: string) => { if (v.trim()) channels[k] = v.trim(); };
    put("telegram_bot_token", tgToken);
    put("telegram_chat_id", tgChat);
    put("webhook_url", whUrl);
    put("webhook_secret", whSecret);
    void test.run(async () => {
      try {
        await api.testAlert(channels);
      } catch (e) {
        // Another test is already running: wait for that one
        if (!(e instanceof ApiError && e.code === "test_running")) throw e;
      }
      await settled();
    });
  };

  const offlineNum = parseIntRange(offline, 0, 86400);
  const trafficNum = parseIntRange(trafficPct, 0, 100);
  const expiryNum = parseIntRange(expiryDays, 0, 365);

  const site = hub.site;
  const dirty = tgToken.trim() !== "" || whSecret.trim() !== ""
    || tgChat.trim() !== (site.telegram_chat_id || "") || whUrl.trim() !== (site.webhook_url || "")
    || normNum(offline) !== (site.offline_grace_sec ?? 90) || normNum(trafficPct) !== (site.traffic_warn_pct ?? 85)
    || normNum(expiryDays) !== (site.expiry_warn_days ?? 7);
  const guard = useLeaveGuard(dirty);

  const saveAll = (): Promise<boolean> => {
    if (save.phase === "busy") return Promise.resolve(false);
    test.reset();
    const bad = (m: () => string) => { save.fail(m); return Promise.resolve(false); };
    if (offlineNum === null) return bad(() => admin().alerts.errOffline);
    if (trafficNum === null) return bad(() => admin().alerts.errTraffic);
    if (expiryNum === null) return bad(() => admin().alerts.errExpiry);
    const body: Record<string, unknown> = {
      telegram_chat_id: tgChat.trim(),
      webhook_url: whUrl.trim(),
      offline_grace_sec: offlineNum,
      traffic_warn_pct: trafficNum,
      expiry_warn_days: expiryNum
    };
    if (tgToken.trim()) body.telegram_bot_token = tgToken.trim();
    if (whSecret.trim()) body.webhook_secret = whSecret.trim();
    return save.run(async () => { await api.saveSettings(body); await onRefresh(); })
      .then((ok) => { if (ok) { setTgToken(""); setWhSecret(""); } return ok; });
  };

  const A = admin();
  const L = A.alerts;

  return (
    <>
      <div class="ph"><h1>{common().nav.alerts}</h1></div>
      <div class="pane sheet">
        <Sec title={L.notify}>
          <div class="fg">
            <Field label="Telegram Bot Token" w={2}><PasswordInput class="input mono" autoComplete="off" value={tgToken} {...limited(setTgToken, LIMITS.secret)} placeholder={hub.site.telegram_token_set ? L.unchanged : ""} /></Field>
            <Field label="Telegram Chat ID" w={2}><input class="input mono" spellcheck={false} value={tgChat} {...limited(setTgChat, LIMITS.chatId)} placeholder="-100…" /></Field>
            <Field label="Webhook" w={2}><input class="input mono" spellcheck={false} value={whUrl} {...limited(setWhUrl, LIMITS.webhookUrl)} placeholder="https://" /></Field>
            <Field label="Webhook Secret" w={2}><PasswordInput class="input mono" autoComplete="off" value={whSecret} {...limited(setWhSecret, LIMITS.secret)} placeholder={hub.site.webhook_secret_set ? L.unchanged : L.optional} /></Field>
          </div>
        </Sec>

        <Sec title={L.thresholds}>
          <div class="fg n3">
            <Cell label={L.offlineAfter}>
              <div class="combo">
                <input class="input mono" aria-label={L.offlineAfter} inputMode="numeric" aria-invalid={offlineNum === null} value={offline} onInput={val(setOffline)} />
                <span class="unit">{L.sec}</span>
              </div>
            </Cell>
            <Cell label={L.trafficAlert}>
              <div class="combo">
                <input class="input mono" aria-label={L.trafficAlert} inputMode="numeric" aria-invalid={trafficNum === null} value={trafficPct} onInput={val(setTrafficPct)} />
                <span class="unit">%</span>
              </div>
            </Cell>
            <Cell label={L.expiryAlert}>
              <div class="combo">
                <input class="input mono" aria-label={L.expiryAlert} inputMode="numeric" aria-invalid={expiryNum === null} value={expiryDays} onInput={val(setExpiryDays)} />
                <span class="unit">{L.days}</span>
              </div>
            </Cell>
          </div>
        </Sec>

        <div class="sheet-f">
          <ActionButton action={test} class="btn lead" done={L.sent} onClick={sendTest}>{L.sendTest}</ActionButton>
          <SheetNote failure={firstFailure(save, test)} held={guard.held} />
          {guard.held ? <button type="button" class="btn discard" onClick={guard.discard}>{A.discard}</button> : null}
          <ActionButton action={save} class="btn primary" quiet={!dirty} done={A.saved} onClick={() => { void guard.saveThenLeave(saveAll); }}>{A.save}</ActionButton>
        </div>
      </div>
    </>
  );
}

/* ----------------------------------------------------------------- settings */

const THEME_KEYS: SiteTheme[] = ["auto", "light", "dark"];

const dlError = (code: string): string => {
  const t = admin().settings;
  return t.dlErrors[code] ?? (/^http_\d+$/.test(code) ? `HTTP ${code.slice(5)}` : code || t.unknownReason);
};

type MmdbViewState =
  | { kind: "running"; received: number; total: number }
  | { kind: "error"; message: string }
  | { kind: "ready"; active: boolean };

function deriveMmdbState(hub: HubState, dlAction: Action): MmdbViewState {
  const dl = hub.site.mmdb_dl;
  if (dl?.state === "running") return { kind: "running", received: dl.received, total: dl.total };
  if (dlAction.phase === "failed") return { kind: "error", message: dlAction.message };
  if (dl?.state === "error") return { kind: "error", message: admin().settings.dlFailed(dlError(dl.error)) };
  return { kind: "ready", active: !!hub.site.mmdb_active };
}

function MmdbStatus({ hub, dlAction }: { hub: HubState; dlAction: Action }) {
  const st = deriveMmdbState(hub, dlAction);
  if (st.kind === "running") {
    const pct = st.total > 0 ? Math.min(100, (st.received / st.total) * 100) : 0;
    return (
      <output class="calc dl">
        {/* One column wide: a percentage in a fixed box when the size is known, else the bytes so far. */}
        <span class="pct">{st.total > 0 ? `${Math.floor(pct)}%` : fmtBytes(st.received)}</span>
        <span class={`bar${st.total > 0 ? "" : " busy"}`}><i style={st.total > 0 ? { transform: `scaleX(${(pct / 100).toFixed(4)})` } : undefined} /></span>
      </output>
    );
  }
  if (st.kind === "error") return <output class="calc line err" role="alert">{st.message}</output>;
  return (
    <output class="calc">
      <span class={`sd${st.active ? "" : " warn"}`} />
      {st.active ? admin().settings.loaded : admin().settings.notLoaded}
    </output>
  );
}

const CUR_PW_ID = "culse-cur-pw";
const focusCurrent = () => document.getElementById(CUR_PW_ID)?.focus();

function SettingsAdmin({ hub, wsLive, onRefresh }: { hub: HubState; wsLive: boolean; onRefresh: () => Promise<unknown> }) {
  const site = hub.site;
  const [title, setTitle] = useState(site.title);
  const [theme, setTheme] = useState<SiteTheme>(site.theme || "auto");
  const [globe, setGlobe] = useState(site.globe_open);
  const [mmdbUrl, setMmdbUrl] = useState(site.mmdb_url || "");
  const [user, setUser] = useState(site.admin_username || "admin");
  const [newPw, setNewPw] = useState("");
  const [curPw, setCurPw] = useState("");
  const [cpErr, setCpErr] = useState<"" | "required" | "wrong">("");

  const save = useAction();
  const dl = useAction();
  const downloading = site.mmdb_dl?.state === "running";

  // Fallback poll while downloading an MMDB if the live WebSocket is interrupted.
  useEffect(() => {
    if (!downloading || wsLive) return;
    const t = window.setInterval(() => { void onRefresh(); }, 2000);
    return () => clearInterval(t);
  }, [downloading, wsLive]);

  const dirty = title.trim() !== site.title || theme !== (site.theme || "auto") || globe !== site.globe_open
    || user.trim() !== (site.admin_username || "admin") || newPw !== "";
  const guard = useLeaveGuard(dirty);

  const saveAll = (): Promise<boolean> => {
    if (save.phase === "busy") return Promise.resolve(false);
    const name = user.trim();
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(name)) { save.fail(() => admin().settings.errUsername); return Promise.resolve(false); }
    const payload: Record<string, unknown> = {
      site_title: title.trim() || "culse",
      theme,
      globe_open: globe
    };
    if (name !== (site.admin_username || "admin")) payload.admin_username = name;
    if (newPw) payload.new_password = newPw;
    // Changing the sign-in needs the current password; nothing is sent without it.
    const credential = "admin_username" in payload || "new_password" in payload;
    if (credential && !curPw) { setCpErr("required"); focusCurrent(); return Promise.resolve(false); }
    if (credential) payload.current_password = curPw;
    let wrong = false;
    return save.run(async () => {
      try { await api.saveSettings(payload); } catch (e) { wrong = e instanceof ApiError && e.code === "invalid_current_password"; throw e; }
      await onRefresh();
    }).then((ok) => {
      if (ok) { setNewPw(""); setCurPw(""); setCpErr(""); }
      else if (wrong) { save.reset(); setCpErr("wrong"); focusCurrent(); }
      return ok;
    });
  };

  const download = () => {
    if (downloading || dl.phase === "busy") return;
    const url = mmdbUrl.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) { dl.fail(() => admin().settings.errUrl); return; }
    void dl.run(async () => { await api.downloadMmdb(url); await onRefresh(); });
  };

  const A = admin();
  const t = A.settings;
  const c = common();

  return (
    <>
      <div class="ph"><h1>{c.nav.settings}</h1></div>
      <div class="pane sheet">
        <Sec title={t.site}>
          <div class="fg">
            <Field label={t.siteTitle} w={2}><input class="input" value={title} {...limited(setTitle, LIMITS.siteTitle)} /></Field>
            <Cell label={t.defaultTheme}>
              <Seg label={t.defaultTheme} value={theme} options={THEME_KEYS.map((k) => ({ value: k, label: c.mode[k] }))} onChange={setTheme} />
            </Cell>
            <Cell label={t.globe}>
              <Seg label={t.globe} value={globe ? "open" : "shut"} options={[{ value: "open", label: t.globeOpen }, { value: "shut", label: t.globeShut }]} onChange={(v) => setGlobe(v === "open")} />
            </Cell>
          </div>
        </Sec>

        <PingTargets hub={hub} onRefresh={onRefresh} />

        <Sec title={t.region}>
          <div class="fg">
            <Cell label="MMDB"><MmdbStatus hub={hub} dlAction={dl} /></Cell>
            <Cell label={t.fromUrl} w={3}>
              <div class="pair">
                <input
                  class="input mono"
                  aria-label={t.mmdbUrl}
                  spellcheck={false}
                  value={mmdbUrl}
                  {...limited((v) => { setMmdbUrl(v); if (dl.phase === "failed") dl.reset(); }, LIMITS.mmdbUrl)}
                  placeholder="https://"
                />
                <ActionButton action={dl} done={t.started} disabled={downloading} onClick={download}><Icon name="download" size={14} />{t.download}</ActionButton>
              </div>
            </Cell>
          </div>
        </Sec>

        <Sec title={t.admin}>
          <div class="fg n3 long">
            <Field label={t.username}>
              <input class="input" autoComplete="username" autoCapitalize="none" spellcheck={false} maxLength={32} value={user} onInput={val(setUser)} />
            </Field>
            <Field label={t.currentPassword} hint={t.currentHint} error={cpErr === "required" ? t.currentRequired : cpErr === "wrong" ? t.currentWrong : ""}>
              <PasswordInput id={CUR_PW_ID} class="input" autoComplete="current-password" aria-invalid={cpErr ? true : undefined} value={curPw} onInput={(e) => { setCurPw(e.currentTarget.value); setCpErr(""); }} />
            </Field>
            <Field label={t.newPassword}>
              <PasswordInput class="input" autoComplete="new-password" value={newPw} onInput={val(setNewPw)} placeholder={A.alerts.unchanged} />
            </Field>
          </div>
        </Sec>

        <Sec title={t.data}>
          <div class="fg">
            <Cell label={t.dataDir} w={2}><output class="calc line pick">{site.data_dir || "—"}</output></Cell>
            <Cell label={t.database}><output class="calc">{fmtBytes(site.sqlite_bytes)}</output></Cell>
            <Cell>
              <a class="btn" href="/api/admin/backup" download="culse-backup.db"><Icon name="download" size={14} />{t.backup}</a>
            </Cell>
          </div>
        </Sec>

        <div class="sheet-f">
          <SheetNote failure={save.message} held={guard.held} />
          {guard.held ? <button type="button" class="btn discard" onClick={guard.discard}>{A.discard}</button> : null}
          <ActionButton action={save} class="btn primary" quiet={!dirty} done={A.saved} onClick={() => { void guard.saveThenLeave(saveAll); }}>{A.save}</ActionButton>
        </div>
      </div>
    </>
  );
}

/* --------------------------------------------------------------------- root */

export function AdminView({ hub, route, wsLive, onRefresh }: AdminViewProps) {
  if (route.kind === "add") return <AddFlow onRefresh={onRefresh} />;
  if (route.kind === "edit") {
    const node = hub.nodes.find((n) => n.id === route.nodeId);
    if (!node) {
      return <div class="ph"><BackToNodes /><h1>{common().nodeMissing}</h1></div>;
    }
    return <EditFlow key={node.id} node={node} onRefresh={onRefresh} />;
  }
  if (route.kind === "admin" && route.tab === "alerts") return <AlertsAdmin hub={hub} onRefresh={onRefresh} />;
  if (route.kind === "admin" && route.tab === "settings") return <SettingsAdmin hub={hub} wsLive={wsLive} onRefresh={onRefresh} />;
  return <NodesAdmin hub={hub} />;
}
