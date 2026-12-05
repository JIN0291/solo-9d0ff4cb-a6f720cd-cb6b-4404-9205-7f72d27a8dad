/* CI 分片退役演练台 - 前端逻辑（原生 JS，无构建依赖） */
"use strict";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  data: null,
  lastReportPayload: null,
  queryArtifact: "",
  dismissedOps: new Set(),
  loggedBootNotes: new Set(),
  queue: { preview: null, previewText: "", gateOpen: true },
};

/* ------------------------------------------------------------------ utils */
function escapeHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}（${n.toLocaleString("en-US")} B）`;
}

function fmtTime(iso) {
  if (!iso) return "–";
  return iso.replace("T", " ").replace("Z", " UTC");
}

function shortId(id) {
  return id ? (id.length > 18 ? id.slice(0, 18) + "…" : id) : "–";
}

function nowClock() {
  const d = new Date();
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function addLog(message, level = "info") {
  const ul = $("#client-log");
  const li = document.createElement("li");
  li.className = level;
  li.innerHTML = `<span class="t">${nowClock()}</span>${escapeHtml(message)}`;
  ul.prepend(li);
  while (ul.children.length > 60) ul.lastChild.remove();
}

function toast(message, level = "info", timeout = 4200) {
  const wrap = $("#toast-wrap");
  const el = document.createElement("div");
  el.className = `toast ${level}`;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity .3s"; }, timeout - 300);
  setTimeout(() => el.remove(), timeout);
}

async function api(method, path, body) {
  const opts = { method, headers: { "Accept": "application/json" } };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let resp;
  try {
    resp = await fetch(path, opts);
  } catch (networkErr) {
    const err = new Error(`网络错误：${networkErr.message}（服务是否已启动？）`);
    err.network = true;
    throw err;
  }
  let data = null;
  try { data = await resp.json(); } catch (_) { /* 非 JSON */ }
  if (!resp.ok || (data && data.ok === false)) {
    const err = new Error((data && data.error) || `HTTP ${resp.status}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ------------------------------------------------------------ rendering */
function renderModeBadge(mode) {
  const badge = $("#mode-badge");
  const text = $("#mode-text");
  badge.className = "mode-badge ";
  if (mode === "retired") {
    badge.classList.add("mode-retired");
    text.textContent = "退役已生效 · 单库（保留分片）";
  } else if (mode === "switching") {
    badge.classList.add("mode-switching");
    text.textContent = "切换中 · 双分片过渡窗口";
  } else {
    badge.classList.add("mode-dual");
    text.textContent = "双分片运行中 · 读写正常";
  }
}

const SHARD_STATUS_TEXT = {
  active: ["状态：正常读写（ACTIVE）", "status-active"],
  switching_target: ["状态：本次退役目标 · 切换窗口（SWITCHING）", "status-switching_target"],
  retired_pending_detach: ["状态：已退役生效，库文件待移走（RETired → pending detach）", "status-retired_pending_detach"],
  retired_detached: ["状态：退役库已移走归档（DETACHED），历史已并入保留库", "status-retired_detached"],
};

function renderShards(shards) {
  for (const s of shards) {
    $(`#${s.name}-events`).textContent = s.exists ? `${s.events} 条` : "库文件已移走";
    $(`#${s.name}-bytes`).textContent = s.exists ? fmtBytes(s.total_bytes) : "—（已合并）";
    $(`#${s.name}-filesize`).textContent = s.exists ? fmtBytes(s.file_bytes) : "—";
    const statusEl = $(`#${s.name}-status`);
    const [txt, cls] = SHARD_STATUS_TEXT[s.status] || [`状态：${s.status}`, ""];
    statusEl.textContent = txt;
    statusEl.className = `shard-status ${cls}`;
  }
}

function phaseTag(phase) {
  const map = {
    paused: ["暂停检查点 PAUSED", "tag-paused"],
    draining: ["切换窗口 DRAINING", "tag-draining"],
    merging: ["合并入账 MERGING", "tag-merging"],
    completed: ["退役完成 COMPLETED", "tag-completed"],
    failed: ["失败已回滚 FAILED", "tag-failed"],
  };
  const [txt, cls] = map[phase] || [phase, "tag-active"];
  return `<span class="tag ${cls}">${escapeHtml(txt)}</span>`;
}

function renderOpPanel(snap) {
  const panel = $("#op-panel");
  // 活动中的操作优先；终态后 active_op 为空，回退展示最近一次操作卡片
  // （提供“移走退役库”按钮与失败原因，直到值班员关闭或开启新一轮）。
  let op = snap.active_op || snap.latest_op;
  if (!op) {
    panel.innerHTML = "";
    return;
  }
  if (!snap.active_op && state.dismissedOps.has(op.id)) {
    panel.innerHTML = "";
    return;
  }
  const steps = [
    { key: "paused", label: "开始退役·检查点" },
    { key: "draining", label: "切换窗口" },
    { key: "merging", label: "合并幂等入账" },
    { key: "completed", label: "退役生效" },
  ];
  const order = ["paused", "draining", "merging", "completed"];
  const idx = order.indexOf(op.phase);
  let stepper = '<div class="stepper">';
  steps.forEach((st, i) => {
    let cls = "";
    if (op.phase === "failed") {
      cls = i <= Math.max(0, order.indexOf("draining")) ? "done" : "";
      if (i === Math.max(0, order.indexOf(op.errorStage || "draining"))) cls = "fail";
    } else if (op.phase === "completed") {
      cls = "done";
    } else if (i < idx) cls = "done";
    else if (i === idx) cls = "active";
    stepper += `<div class="step ${cls}"><span class="bubble">${i + 1}</span><span>${st.label}</span></div>`;
    if (i < steps.length - 1) stepper += `<span class="step-line ${i < idx || op.phase === "completed" ? "done" : ""}"></span>`;
  });
  stepper += "</div>";

  let actions = "";
  if (op.phase === "paused") {
    actions = `
      <div class="op-actions">
        <button class="btn btn-primary" data-op-action="resume" data-op-id="${op.id}">▶ 继续切换</button>
        <button class="btn btn-danger" data-op-action="fail" data-op-id="${op.id}">⛔ 模拟失败（回滚双分片）</button>
        <span class="fault-controls">
          <label><input type="checkbox" id="resume-inject" /> 继续时注入故障</label>
          <select id="resume-stage">
            <option value="drain">故障点：切换窗口</option>
            <option value="merge">故障点：合并事务（回滚）</option>
            <option value="cutover">故障点：切流提交</option>
          </select>
          <label>窗口延迟 <input type="number" id="resume-delay" value="${op.switch_delay_ms}" min="0" max="60000" step="100" /> ms</label>
        </span>
      </div>`;
  } else if (op.phase === "draining" || op.phase === "merging") {
    actions = `
      <div class="op-actions">
        <span class="tag tag-draining">后台切换进行中，可同时上报 / 查询</span>
        <button class="btn btn-danger" data-op-action="fail" data-op-id="${op.id}">🛑 注入中止并回滚</button>
      </div>`;
  } else if (op.phase === "completed") {
    const detached = op.detail && op.detail.detached;
    if (detached) {
      actions = `
        <div class="detach-info">
          ✅ 退役库已移走：${escapeHtml((detached.files || []).join("<br/>") || "（文件已不在原位置）")}<br/>
          归档目录：<code>${escapeHtml(snap.archive_dir)}</code><br/>
          下一步：在宿主机执行 <code>docker compose restart drill</code> 重启，然后确认本页总量与上报。
        </div>`;
    } else {
      actions = `
        <div class="op-actions">
          <button class="btn btn-warn" data-op-action="detach" data-op-id="${op.id}">📦 移走退役库 ${op.target}.db（归档到 data/retired/）</button>
        </div>
        <div class="op-detail">合并明细：${JSON.stringify(op.detail.merge || {})}</div>`;
    }
  } else if (op.phase === "failed") {
    actions = `
      <div class="op-actions">
        <span class="tag tag-failed">双分片读写已恢复</span>
        <button class="btn btn-ghost" data-op-action="dismiss" data-op-id="${op.id}">知道了（可在上方开始新一轮退役）</button>
      </div>`;
  }

  const errorBox = op.error ? `<div class="op-error"><b>故障 / 回滚原因：</b>${escapeHtml(op.error)}</div>` : "";
  const detailLines = [];
  if (op.detail && op.detail.message) detailLines.push(escapeHtml(op.detail.message));
  if (op.detail && op.detail.merge) detailLines.push(`合并：源库 ${op.detail.merge.source_events} 条，实际插入保留库 ${op.detail.merge.inserted} 条（重复 event_id 已忽略）`);
  if (op.inject_failure) detailLines.push(`本次继续携带故障注入，故障点：${op.fail_stage}`);
  if (op.abort_requested) detailLines.push("已收到中止请求");

  panel.innerHTML = `
    <div class="op-card phase-${op.phase}">
      <div class="op-head">
        ${phaseTag(op.phase)}
        <span class="op-id">${escapeHtml(op.id)}</span>
        <span class="hint">目标分片 <b>${op.target}</b> → 保留 <b>${op.retained}</b> · 更新于 ${fmtTime(op.updated_at)}</span>
      </div>
      ${stepper}
      ${detailLines.map((l) => `<div class="op-detail">${l}</div>`).join("")}
      ${errorBox}
      ${actions}
    </div>`;
}

function renderOpsTable(ops) {
  const tbody = $("#ops-table tbody");
  if (!ops.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">暂无退役操作</td></tr>`;
    return;
  }
  tbody.innerHTML = ops.map((op) => {
    let detail = "";
    if (op.phase === "failed") detail = `<span style="color:var(--red)">${escapeHtml(op.error || "失败")}</span>`;
    else if (op.phase === "completed") {
      const m = op.detail && op.detail.merge;
      const d = op.detail && op.detail.detached;
      detail = `合并 ${m ? `${m.source_events}→插入 ${m.inserted}` : "?"} 条` + (d ? "；<b>已移库归档</b>" : "；待移库");
    } else {
      detail = (op.detail && op.detail.message) || "";
    }
    return `<tr>
      <td class="mono">${escapeHtml(shortId(op.id))}</td>
      <td><span class="tag tag-${op.target === "a" ? "a" : "b"}">${op.target}</span> → <span class="tag tag-${op.retained === "a" ? "a" : "b"}">${op.retained}</span></td>
      <td>${phaseTag(op.phase)}</td>
      <td class="mono">${fmtTime(op.updated_at)}</td>
      <td>${detail}</td>
    </tr>`;
  }).join("");
}

function renderRetireGate(snap) {
  const retired = snap.mode === "retired";
  const startBtn = $("#btn-retire-start");
  if (startBtn) startBtn.disabled = retired;
  $$('input[name="retire-target"]').forEach((r) => { r.disabled = retired; });
  const box = $(".retire-start");
  if (!box) return;
  let note = $("#retire-gate-note");
  if (retired && !note) {
    note = document.createElement("div");
    note.id = "retire-gate-note";
    note.className = "dedup-note";
    note.style.marginTop = "10px";
    note.innerHTML = "✅ 已有分片退役生效，当前为保留单库运行。如需重新演练，请点击上报区的“重置演练数据”。";
    box.appendChild(note);
  } else if (!retired && note) {
    note.remove();
  }
}

async function refreshState() {
  try {
    const snap = await api("GET", "/api/state");
    state.data = snap;
    renderModeBadge(snap.mode);
    renderShards(snap.shards);
    renderOpPanel(snap);
    renderOpsTable(snap.ops);
    renderRetireGate(snap);
    renderQueueGate(snap);
    $("#data-dir-line").textContent = `data_dir: ${snap.data_dir}`;
    $("#footer-time").textContent = `服务端时间 ${snap.server_time}`;
    const dot = $("#health-dot");
    dot.classList.remove("bad");
    $("#health-text").textContent = "服务正常";
    for (const note of snap.boot_notes || []) {
      if (!state.loggedBootNotes.has(note)) {
        state.loggedBootNotes.add(note);
        addLog(`启动恢复：${note}`, "info");
      }
    }
    return snap;
  } catch (err) {
    const dot = $("#health-dot");
    dot.classList.add("bad");
    $("#health-text").textContent = "服务不可达";
    $("#mode-text").textContent = "无法连接服务";
    $("#mode-badge").className = "mode-badge mode-dual";
    return null;
  }
}

/* ------------------------------------------------------------ totals */
function entryBarRow(label, bytes, total, cls) {
  const pct = total > 0 ? Math.max(0, Math.min(100, (bytes / total) * 100)) : 0;
  return `<div class="entry-bar-row">
    <span>${label}</span>
    <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct.toFixed(2)}%"></div></div>
    <span class="num mono">${fmtBytes(bytes)}</span>
  </div>`;
}

function renderQueryResult(q) {
  const box = $("#query-result");
  if (!q.found || q.total_bytes === 0) {
    box.className = "result-box muted";
    box.innerHTML = `制品 <b>${escapeHtml(q.artifact)}</b> 暂无已入账增量（或名称不匹配）。`;
    return;
  }
  const by = q.by_entry || {};
  const aBytes = (by.a && by.a.bytes) || 0;
  const bBytes = (by.b && by.b.bytes) || 0;
  box.className = "result-box ok";
  box.innerHTML = `
    <div class="query-hero">
      <span class="big">${q.total_bytes.toLocaleString("en-US")}</span>
      <span class="unit">bytes · ${fmtBytes(q.total_bytes)}</span>
    </div>
    <div class="query-meta">制品 <b>${escapeHtml(q.artifact)}</b> · 去重后事件 ${q.unique_events} 条 · 读取分片：${(q.read_shards || []).join("、")}</div>
    <div class="entry-bars">
      ${entryBarRow("入口 A 原始贡献", aBytes, q.total_bytes, "a")}
      ${entryBarRow("入口 B 原始贡献", bBytes, q.total_bytes, "b")}
    </div>
    ${q.duplicates_collapsed ? `<div class="dedup-note"><span class="warn">⚠ 跨片折叠重复 event_id ${q.duplicates_collapsed} 个</span>（同一增量在多份库出现，仅计一次）</div>` : `<div class="dedup-note">跨片重复折叠：0（每个 event_id 仅计一次）</div>`}
    ${(q.conflicts || []).length ? `<div class="dedup-note"><span class="warn">载荷冲突 ${q.conflicts.length} 个：${escapeHtml(JSON.stringify(q.conflicts))}</span></div>` : ""}
  `;
}

async function runQuery(artifact) {
  state.queryArtifact = artifact || "";
  const qs = artifact ? `?artifact=${encodeURIComponent(artifact)}` : "";
  const q = await api("GET", `/api/totals${qs}`);
  if (artifact) renderQueryResult(q);
  return q;
}

async function loadTotalsTable() {
  try {
    const q = await api("GET", "/api/totals");
    const tbody = $("#totals-table tbody");
    if (!q.artifacts.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="muted">暂无数据，可先“生成示例流量”或上报增量</td></tr>`;
      $("#dedup-note").textContent = "";
      return;
    }
    tbody.innerHTML = q.artifacts.map((a) => {
      const ua = a.by_entry.a || { bytes: 0 };
      const ub = a.by_entry.b || { bytes: 0 };
      return `<tr>
        <td><a href="#" class="artifact-link" data-artifact="${escapeHtml(a.artifact)}">${escapeHtml(a.artifact)}</a></td>
        <td class="num"><b>${a.total_bytes.toLocaleString("en-US")}</b><br><span class="muted">${fmtBytes(a.total_bytes)}</span></td>
        <td class="num">${a.unique_events}</td>
        <td class="num mono">${fmtBytes(ua.bytes)}</td>
        <td class="num mono">${fmtBytes(ub.bytes)}</td>
      </tr>`;
    }).join("");
    $("#dedup-note").innerHTML = q.duplicates_collapsed
      ? `本次汇总跨片折叠重复 event_id <b>${q.duplicates_collapsed}</b> 个；冲突 <b>${q.conflicts.length}</b> 个。`
      : `汇总按 event_id 全局去重 · 共 ${q.unique_event_total} 条唯一已入账增量 · 读取分片 ${q.read_shards.join("、")}`;
    // datalist
    $("#artifact-list").innerHTML = q.artifacts.map((a) => `<option value="${escapeHtml(a.artifact)}"></option>`).join("");
  } catch (err) {
    addLog(`加载总量表失败：${err.message}`, "err");
  }
}

/* ------------------------------------------------------------ ledger */
async function loadLedger() {
  try {
    const data = await api("GET", "/api/increments?limit=40");
    const tbody = $("#ledger-table tbody");
    if (!data.items.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted">暂无已入账增量</td></tr>`;
      return;
    }
    tbody.innerHTML = data.items.map((r) => `<tr>
      <td class="mono">${fmtTime(r.created_at)}</td>
      <td><span class="tag tag-${r.entry === "a" ? "a" : "b"}">${escapeHtml(r.entry || "?")}</span></td>
      <td class="mono">${escapeHtml(r.physical_shard || "?")}.db</td>
      <td>${escapeHtml(r.artifact)}</td>
      <td class="num">${Number(r.bytes).toLocaleString("en-US")}</td>
      <td class="mono" title="${escapeHtml(r.event_id)}">${escapeHtml(shortId(r.event_id))}</td>
    </tr>`).join("");
  } catch (err) {
    addLog(`加载台账失败：${err.message}`, "err");
  }
}

/* ------------------------------------------------------------ report form */
function randomEventId() {
  return "evt_" + Math.random().toString(16).slice(2, 10) + Date.now().toString(16).slice(-6);
}

function setReportResult(kind, html) {
  const box = $("#report-result");
  box.className = `result-box ${kind}`;
  box.innerHTML = html;
}

function reportPayloadFromForm() {
  const policyEl = document.querySelector('input[name="policy"]:checked');
  const policy = policyEl ? policyEl.value : "normal";
  const payload = {
    entry: $("#report-entry").value,
    artifact: $("#report-artifact").value.trim(),
    bytes: Number($("#report-bytes").value),
    event_id: $("#report-event-id").value.trim(),
    note: $("#report-note").value.trim(),
    switch_policy: policy === "wait" ? "wait" : policy,
  };
  if (policy === "wait") payload.wait_timeout_ms = Number($("#wait-timeout").value) || 4000;
  return payload;
}

async function submitReport(payload, { isReplay = false } = {}) {
  const t0 = performance.now();
  try {
    const r = await api("POST", "/api/report", payload);
    const ms = Math.round(performance.now() - t0);
    state.lastReportPayload = { ...payload };
    const kind = r.duplicate ? "dup" : "ok";
    setReportResult(kind, `
      <div class="kv">
        <dt>结果</dt><dd>${r.duplicate ? "🔁 重复事件，已确认但未重复计数" : "✅ 已提交并入账（事务提交后返回）"}</dd>
        <dt>event_id</dt><dd>${escapeHtml(r.event_id)}</dd>
        <dt>写入物理库</dt><dd>shard_${escapeHtml(r.routed_to)}.db ${r.duplicate ? "（已存在记录所在库）" : ""}</dd>
        <dt>路由</dt><dd>${escapeHtml(r.route || "home")} · ${escapeHtml(r.message || "")}</dd>
        <dt>载荷</dt><dd>${escapeHtml(r.artifact)} · ${Number(r.bytes).toLocaleString("en-US")} B · ${ms} ms</dd>
      </div>
      <div style="margin-top:8px">
        <button class="btn btn-ghost btn-sm" id="btn-replay-last" type="button">🔁 用同一 event_id 重放一次（验证幂等）</button>
      </div>`);
    addLog(
      `${r.duplicate ? "重放去重" : "上报入账"} entry=${payload.entry} artifact=${payload.artifact} bytes=${payload.bytes} -> shard_${r.routed_to}（${r.route}）${r.duplicate ? " [duplicate]" : ""}`,
      r.duplicate ? "info" : "ok"
    );
    const replayBtn = $("#btn-replay-last");
    if (replayBtn) replayBtn.addEventListener("click", () => submitReport(state.lastReportPayload, { isReplay: true }));
    // 新事件成功后换一个 ID，方便连续上报；重放时保留原 ID。
    if (!isReplay && !r.duplicate) $("#report-event-id").value = randomEventId();
    refreshData();
    markQueueLedgerChanged(r.duplicate ? "同 event_id 重放确认" : `上报 ${r.event_id} 已入账`);
    return r;
  } catch (err) {
    if (err.status === 503 && err.data && err.data.code === "SWITCH_IN_PROGRESS") {
      setReportResult("busy", `
        <b>⏳ 切换短等超时（503）：增量<b>尚未入账</b>，总量不会包含它。</b><br/>
        ${escapeHtml(err.message)}<br/>
        可在切换结束后用<b>同一 event_id</b> 重试（服务端幂等，不会重复计数）。
        <div style="margin-top:8px"><button class="btn btn-warn btn-sm" id="btn-retry-busy" type="button">🔄 立即用同一 event_id 重试</button></div>`);
      addLog(`上报短等超时未入账 event=${payload.event_id}，可重试`, "busy");
      const retry = $("#btn-retry-busy");
      if (retry) retry.addEventListener("click", () => submitReport(payload));
    } else if (err.status === 409) {
      setReportResult("err", `<b>409 幂等冲突：</b>${escapeHtml(err.message)}`);
      addLog(`上报冲突：${err.message}`, "err");
      toast(err.message, "err", 6000);
    } else {
      setReportResult("err", `<b>上报失败：</b>${escapeHtml(err.message)}`);
      addLog(`上报失败：${err.message}`, "err");
      toast(err.message, "err");
    }
    return null;
  }
}

/* ------------------------------------------------------------ retirement actions */
async function retireAction(action, opId, btn) {
  const busy = btn ? btn.disabled = true : null;
  try {
    if (action === "resume") {
      const inject = $("#resume-inject") && $("#resume-inject").checked;
      const stage = $("#resume-stage") ? $("#resume-stage").value : "drain";
      const delay = $("#resume-delay") ? Number($("#resume-delay").value) : 1200;
      const r = await api("POST", `/api/retire/${encodeURIComponent(opId)}/resume`, {
        switch_delay_ms: delay,
        inject_failure: !!inject,
        fail_stage: stage,
      });
      addLog(`退役 ${opId} 继续切换（延迟 ${delay}ms${inject ? `，注入故障@${stage}` : ""}）`, inject ? "busy" : "info");
      toast(inject ? "已开始切换，将在指定故障点模拟失败并回滚" : "切换已开始，可继续上报/查询", inject ? "busy" : "ok");
    } else if (action === "fail") {
      const r = await api("POST", `/api/retire/${encodeURIComponent(opId)}/fail`, {
        reason: "页面值班员手动模拟失败",
      });
      const phase = r.op.phase;
      addLog(`退役 ${opId} 触发模拟失败/中止，当前阶段=${phase}`, "err");
      toast(phase === "failed" ? "已回滚，恢复双分片读写" : "中止信号已发出，等待切换线程回滚", phase === "failed" ? "err" : "busy");
    } else if (action === "detach") {
      const r = await api("POST", `/api/retire/${encodeURIComponent(opId)}/detach`, {});
      addLog(`退役库已移走：${r.moved_files.join(", ") || "（此前已移走）"}`, "info");
      toast("退役库已归档移走；请重启服务后核对总量", "ok", 6000);
    } else if (action === "dismiss") {
      // 失败卡片的“知道了”：仅本地收起卡片，服务端操作记录保留在历史表。
      state.dismissedOps.add(opId);
      addLog("失败操作已确认；可在上方开始新一轮退役", "info");
    }
    await refreshState();
    refreshData();
  } catch (err) {
    addLog(`退役操作 ${action} 失败：${err.message}`, "err");
    toast(err.message, "err", 6000);
    await refreshState();
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ------------------------------------------------------------ legacy queue */
// 示例队列：前 6 条与「生成示例流量」的固定 event_id/载荷完全一致
// （seed 使用固定随机种子，字节数可复现），先种示例流量再核对可看到“已到账”。
const QUEUE_SAMPLE = [
  { event_id: "evt-seed-001-ci-build-1024", entry: "a", artifact: "ci-artifact/app-linux-x64.tar.gz", bytes: 18477761, note: "示例流量" },
  { event_id: "evt-seed-002-ci-build-1024", entry: "b", artifact: "ci-artifact/app-linux-arm64.tar.gz", bytes: 17914259, note: "示例流量" },
  { event_id: "evt-seed-003-ci-build-1025", entry: "a", artifact: "ci-artifact/sdk.zip", bytes: 4161026, note: "示例流量" },
  { event_id: "evt-seed-004-ci-build-1026", entry: "b", artifact: "ci-artifact/frontend-dist.tar.gz", bytes: 2856224, note: "示例流量" },
  { event_id: "evt-seed-005-ci-cache", entry: "a", artifact: "ci-cache/node-modules.tar.zst", bytes: 96460857, note: "示例流量" },
  { event_id: "evt-seed-006-ci-cache", entry: "b", artifact: "ci-cache/pypi-wheels.tar.zst", bytes: 61176753, note: "示例流量" },
  // 未到账 + 队列内同号同值副本（应保留第一条、折叠副本）
  { event_id: "evt-legacy-001", entry: "a", artifact: "ci-build-1024/app-linux-x64.tar.gz", bytes: 18432000 },
  { event_id: "evt-legacy-001", entry: "a", artifact: "ci-build-1024/app-linux-x64.tar.gz", bytes: 18432000, note: "重复粘贴" },
  { event_id: "evt-legacy-002", entry: "b", artifact: "ci-cache/node-modules.tar.zst", bytes: 96500000 },
  // 队列内同号异值冲突
  { event_id: "evt-legacy-conflict", entry: "a", artifact: "ci-build-1025/sdk.zip", bytes: 4210000 },
  { event_id: "evt-legacy-conflict", entry: "b", artifact: "ci-build-1025/sdk.zip", bytes: 4209999 },
  // 与台账同号异值：可在①区用 event_id=evt-ledger-mismatch、bytes=500 上报后重新核对
  { event_id: "evt-ledger-mismatch", entry: "a", artifact: "ci-build-1026/frontend-dist.tar.gz", bytes: 999 },
];

function parseQueueText() {
  const text = $("#queue-input").value.trim();
  if (!text) throw new Error("请先粘贴遗留队列 JSON 数组");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`JSON 解析失败：${e.message}`);
  }
  const arr = Array.isArray(parsed) ? parsed
    : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
  if (!arr) throw new Error("内容必须是 JSON 数组（或 {\"items\": [...]} 包装）");
  if (arr.length === 0) throw new Error("队列不能为空，至少需要 1 条上报请求");
  if (arr.length > 100) throw new Error(`最多 100 条，当前粘贴了 ${arr.length} 条`);
  return arr;
}

function showQueueError(message) {
  const box = $("#queue-result");
  box.hidden = false;
  box.className = "result-box err";
  box.textContent = `⚠ ${message}`;
}

function markQueueLedgerChanged(reason) {
  if (!state.queue.preview) return;
  const hint = $("#queue-stale-hint");
  hint.hidden = false;
  hint.textContent = `台账在最近一次预览后发生变化（${reason}）。建议重新点「核对预览」刷新结论；直接点「下载补报清单」时，服务端也会用 A/B 两库最新同一时点数据重新核对，自动剔除已到账项与冲突项。`;
}

function renderQueueGate(snap) {
  const open = snap.mode === "dual" && !snap.active_op;
  state.queue.gateOpen = open;
  const banner = $("#queue-gate-banner");
  const textarea = $("#queue-input");
  const previewBtn = $("#btn-queue-preview");
  const downloadBtn = $("#btn-queue-download");
  const copyBtn = $("#btn-queue-copy");
  const sampleBtn = $("#btn-queue-sample");
  const clearBtn = $("#btn-queue-clear");

  textarea.disabled = !open;
  previewBtn.disabled = !open;
  sampleBtn.disabled = !open;
  clearBtn.disabled = !open;

  if (open) {
    banner.hidden = true;
    banner.classList.remove("closed");
    banner.textContent = "";
    downloadBtn.disabled = !state.queue.preview;
    copyBtn.disabled = !state.queue.preview || state.queue.preview.eligible.length === 0;
  } else {
    banner.hidden = false;
    banner.classList.add("closed");
    let why;
    if (snap.mode === "retired") {
      why = "已有分片退役生效，当前为保留单库运行。遗留队列核对仅适用于“双分片正常读写且未发起退役”的阶段；如需演练该流程请先重置演练数据。";
    } else if (snap.active_op) {
      why = `存在进行中的退役操作 ${snap.active_op.id}（阶段 ${snap.active_op.phase}）。请先继续完成切换或模拟失败回滚，待双分片恢复正常读写后再核对遗留队列。`;
    } else {
      why = `当前路由模式为 ${snap.mode}，双分片未处于正常读写状态，暂不能核对遗留队列。`;
    }
    banner.textContent = "⛔ 门禁未满足：" + why;
    downloadBtn.disabled = true;
    copyBtn.disabled = true;
  }
}

function renderQueueSummary(s) {
  const box = $("#queue-summary");
  const chip = (cls, label, value, title) => `
    <div class="queue-stat ${cls}"${title ? ` title="${escapeHtml(title)}"` : ""}>
      <span class="q-label">${escapeHtml(label)}</span>
      <span class="q-value">${escapeHtml(String(value))}</span>
    </div>`;
  box.innerHTML =
    chip("q-total", "队列输入（条）", s.input_count) +
    chip("", "唯一 event_id", s.unique_event_count,
      `队列内非首见记录 ${s.duplicate_rows_collapsed} 条（同号同值保留第一条）`) +
    chip("q-pending", "未到账 · 可补报", s.pending_count) +
    chip("q-arrived", "已到账", s.arrived_count) +
    chip("q-conflict", "冲突", s.conflict_count) +
    `<div class="queue-meta-line">核对快照时点 ${escapeHtml(s.snapshot_at)} · 只读读取分片 ${(s.read_shards || []).map(escapeHtml).join("、")} · 两库同一读事务时点 · SQLite ${escapeHtml(s.sqlite_version || "")}</div>`;
}

function renderQueueTable(items) {
  const tbody = $("#queue-table tbody");
  if (!items.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="muted">队列中没有可展示的编号。</td></tr>`;
    return;
  }
  tbody.innerHTML = items.map((it) => {
    let copyCell;
    if (it.queue_copy_count > 1) {
      copyCell = `<span class="q-copy-cell ${it.queue_conflict ? "q-copy-bad" : ""}">
        ${it.queue_copy_count} 条同号<br/>${it.queue_conflict ? "⚠ 同号异值" : `同值折叠 ${it.queue_copy_count - 1} 条`}
      </span>`;
    } else {
      copyCell = `<span class="muted">1 条</span>`;
    }
    const ledgerCell = ["a", "b"].map((sh) => {
      const m = (it.ledger_matches || []).find((o) => o.shard === sh);
      const x = (it.ledger_mismatches || []).find((o) => o.shard === sh);
      if (m) {
        return `<div class="q-ledger-cell q-ledger-ok">${sh.toUpperCase()}：✅ 同值 ${Number(m.bytes).toLocaleString("en-US")}B</div>`;
      }
      if (x) {
        return `<div class="q-ledger-cell q-ledger-bad">${sh.toUpperCase()}：❌ 异值 ${Number(x.bytes).toLocaleString("en-US")}B</div>`;
      }
      return `<div class="q-ledger-cell muted">${sh.toUpperCase()}：无此编号</div>`;
    }).join("");
    const reasons = (it.reasons || []).map((r) => `<div>• ${escapeHtml(r)}</div>`).join("");
    return `<tr class="q-row-${it.status}">
      <td class="num mono">${it.index + 1}</td>
      <td class="mono" title="${escapeHtml(it.event_id)}">${escapeHtml(shortId(it.event_id))}</td>
      <td>${escapeHtml(it.artifact)}</td>
      <td class="num">${Number(it.bytes).toLocaleString("en-US")}</td>
      <td>${copyCell}</td>
      <td>${ledgerCell}</td>
      <td class="q-status-cell">
        <span class="tag tag-q-${it.status}">${escapeHtml(it.status_label)}</span>
        <details class="q-reason-details"><summary>核对依据</summary><div class="q-detail-box">${reasons}</div></details>
      </td>
    </tr>`;
  }).join("");
}

function renderQueuePreview(r) {
  state.queue.preview = r;
  state.queue.previewText = $("#queue-input").value;
  $("#queue-result").hidden = true;
  renderQueueSummary(r.summary);
  renderQueueTable(r.items);
  $("#queue-eligible-json").textContent = JSON.stringify(r.eligible, null, 2);
  $("#btn-queue-download").disabled = false;
  $("#btn-queue-copy").disabled = r.eligible.length === 0;
  $("#queue-stale-hint").hidden = true;
}

async function queuePreview({ silent = false } = {}) {
  const btn = $("#btn-queue-preview");
  let items;
  try {
    items = parseQueueText();
  } catch (err) {
    showQueueError(err.message);
    addLog(`遗留队列核对未执行：${err.message}`, "err");
    return null;
  }
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = "核对中…";
  try {
    const r = await api("POST", "/api/queue/preview", items);
    renderQueuePreview(r);
    const s = r.summary;
    addLog(
      `遗留队列核对：输入 ${s.input_count} 条 / 唯一编号 ${s.unique_event_count}；` +
      `未到账 ${s.pending_count}、已到账 ${s.arrived_count}、冲突 ${s.conflict_count}；` +
      `可下载 ${s.eligible_count} 条（快照 ${s.snapshot_at}）`,
      s.conflict_count > 0 ? "busy" : "ok"
    );
    if (!silent) {
      toast(
        `核对完成：可补报 ${s.eligible_count} 条 · 已到账 ${s.arrived_count} 条 · 冲突 ${s.conflict_count} 条`,
        s.conflict_count > 0 ? "busy" : "ok",
        5600
      );
    }
    return r;
  } catch (err) {
    showQueueError(`核对失败：${err.message}`);
    addLog(`遗留队列核对失败：${err.message}`, "err");
    toast(err.message, "err", 6000);
    return null;
  } finally {
    btn.textContent = oldText;
    btn.disabled = !state.queue.gateOpen;
  }
}

async function queueDownload() {
  let items;
  try {
    items = parseQueueText();
  } catch (err) {
    showQueueError(err.message);
    return;
  }
  const btn = $("#btn-queue-download");
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = "重新核对并生成…";
  try {
    const resp = await fetch("/api/queue/download", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(items),
    });
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`;
      try {
        const data = await resp.json();
        if (data && data.error) msg = data.error;
      } catch (_) { /* 非 JSON 错误体 */ }
      throw new Error(msg);
    }
    const blob = await resp.blob();
    const disposition = resp.headers.get("Content-Disposition") || "";
    const match = /filename\*?=(?:UTF-8'')?["']?([^;"']+)/i.exec(disposition);
    const filename = match ? decodeURIComponent(match[1]) : "legacy-requeue.json";
    const count = resp.headers.get("X-Queue-Eligible-Count");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);

    addLog(`已下载补报清单 ${filename}：下载时按两库同一时点重新核对，含 ${count ?? "?"} 条未到账无冲突请求`, "ok");
    toast(`已下载 ${filename}（${count ?? "?"} 条）；清单已按两库最新台账重新核对`, "ok", 5600);
    // 下载用的是最新快照；顺手把预览表刷新到同一时点，保持页面与文件一致。
    await queuePreview({ silent: true });
  } catch (err) {
    showQueueError(`下载补报清单失败：${err.message}`);
    addLog(`下载补报清单失败：${err.message}`, "err");
    toast(err.message, "err", 6000);
  } finally {
    btn.textContent = oldText;
    btn.disabled = !state.queue.gateOpen || !state.queue.preview;
  }
}

async function queueCopy() {
  const r = state.queue.preview;
  if (!r || !r.eligible.length) {
    toast("当前没有可复制的补报清单", "busy");
    return;
  }
  const text = JSON.stringify(r.eligible, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制 ${r.eligible.length} 条补报请求 JSON（与下载文件同构）`, "ok");
    addLog(`复制补报清单 JSON ${r.eligible.length} 条`, "info");
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast(`已复制 ${r.eligible.length} 条补报请求 JSON（兼容方式）`, "ok");
    } catch (e) {
      toast("复制失败，请展开下方 JSON 手动全选复制", "err", 6000);
    }
    ta.remove();
  }
}

function bindQueueEvents() {
  $("#btn-queue-preview").addEventListener("click", () => queuePreview());
  $("#btn-queue-download").addEventListener("click", () => queueDownload());
  $("#btn-queue-copy").addEventListener("click", () => queueCopy());
  $("#btn-queue-sample").addEventListener("click", () => {
    $("#queue-input").value = JSON.stringify(QUEUE_SAMPLE, null, 2);
    $("#queue-stale-hint").hidden = true;
    addLog("已填入示例遗留队列（12 条：6 条种子已到账样例 + 同值重复 + 队列冲突 + 台账异值）", "info");
    toast("已填入示例队列：可先点「生成示例流量」再核对；evt-ledger-mismatch 可在①区以 500B 上报后重核", "info", 7000);
  });
  $("#btn-queue-clear").addEventListener("click", () => {
    $("#queue-input").value = "";
    state.queue.preview = null;
    state.queue.previewText = "";
    $("#queue-summary").innerHTML =
      `<div class="queue-sum-empty muted">尚未核对。粘贴队列后点击「核对预览」。</div>`;
    $("#queue-table tbody").innerHTML =
      `<tr><td colspan="7" class="muted">粘贴队列并核对后，这里逐条显示结论。</td></tr>`;
    $("#queue-eligible-json").textContent = "（核对后显示）";
    $("#queue-result").hidden = true;
    $("#queue-stale-hint").hidden = true;
    $("#btn-queue-download").disabled = true;
    $("#btn-queue-copy").disabled = true;
    addLog("遗留队列输入与核对结果已清空", "info");
  });
  $("#queue-input").addEventListener("input", () => {
    if (state.queue.preview && $("#queue-input").value !== state.queue.previewText) {
      const hint = $("#queue-stale-hint");
      hint.hidden = false;
      hint.textContent = "队列内容已修改且与上次预览不同：请重新点「核对预览」；也可直接点「下载补报清单」（服务端会按当前文本重新核对）。";
    }
  });
}

/* ------------------------------------------------------------ refresh loops */
function refreshData() {
  return Promise.all([loadTotalsTable(), loadLedger()]);
}

function bindEvents() {
  $("#report-event-id").value = randomEventId();

  $("#btn-gen-event").addEventListener("click", () => {
    $("#report-event-id").value = randomEventId();
  });

  $("#report-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const payload = reportPayloadFromForm();
    if (!payload.artifact) { toast("请填写制品名", "err"); return; }
    if (!Number.isFinite(payload.bytes) || payload.bytes < 0) { toast("字节增量必须是非负整数", "err"); return; }
    submitReport(payload);
  });

  $("#query-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const artifact = $("#query-artifact").value.trim();
    try {
      const q = await runQuery(artifact);
      if (!artifact) {
        $("#query-result").className = "result-box muted";
        $("#query-result").textContent = `已加载全部 ${q.artifacts.length} 个制品的累计总量（见下表）。`;
      }
    } catch (err) {
      setReportResult ? null : null;
      $("#query-result").className = "result-box err";
      $("#query-result").textContent = `查询失败：${err.message}`;
    }
  });

  $("#totals-table").addEventListener("click", (e) => {
    const link = e.target.closest(".artifact-link");
    if (!link) return;
    e.preventDefault();
    const artifact = link.dataset.artifact;
    $("#query-artifact").value = artifact;
    runQuery(artifact).then(renderQueryResult).catch((err) => toast(err.message, "err"));
  });

  $("#btn-refresh-ledger").addEventListener("click", loadLedger);
  $("#btn-clear-log").addEventListener("click", () => { $("#client-log").innerHTML = ""; });

  $("#btn-seed").addEventListener("click", async (btn) => {
    const b = btn.target.closest("button");
    b.disabled = true;
    try {
      const r = await api("POST", "/api/seed", {});
      const inserted = r.created.filter((c) => c.outcome === "inserted").length;
      addLog(`生成示例流量完成：${r.created.length} 条示例（新插入 ${inserted} 条，其余幂等命中）`, "ok");
      toast(`示例流量已生成（${inserted} 条新增量）`, "ok");
      await refreshState();
      await refreshData();
      markQueueLedgerChanged("生成了示例流量");
    } catch (err) {
      toast(`生成示例失败：${err.message}`, "err");
      addLog(`生成示例失败：${err.message}`, "err");
    } finally {
      b.disabled = false;
    }
  });

  $("#btn-reset").addEventListener("click", async () => {
    const ok = window.confirm("确定重置演练数据？将删除 data/ 下两份分片库、coordinator 状态与归档目录中的退役库（不可恢复）。");
    if (!ok) return;
    try {
      await api("POST", "/api/admin/reset", {});
      $("#query-result").className = "result-box muted";
      $("#query-result").textContent = "已重置。输入制品名后点击查询。";
      addLog("演练数据已重置，恢复双分片初始状态", "info");
      toast("演练数据已重置", "ok");
      await refreshState();
      await refreshData();
      markQueueLedgerChanged("演练数据已重置，台账已清空重建");
    } catch (err) {
      toast(`重置失败：${err.message}`, "err", 6000);
    }
  });

  $("#btn-retire-start").addEventListener("click", async (e) => {
    const target = document.querySelector('input[name="retire-target"]:checked').value;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const r = await api("POST", "/api/retire/start", { target });
      addLog(`开始退役分片 ${target}：操作 ${r.op.id} 已停在生效前检查点（双分片仍可读写）`, "info");
      toast(`退役 ${target} 已进入暂停检查点，可上报/查询后继续或模拟失败`, "busy", 6000);
      await refreshState();
    } catch (err) {
      toast(`开始退役失败：${err.message}`, "err", 6000);
      addLog(`开始退役失败：${err.message}`, "err");
    } finally {
      btn.disabled = false;
    }
  });

  // 退役面板内按钮（事件委托，面板随轮询重绘）
  $("#op-panel").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-op-action]");
    if (!btn) return;
    retireAction(btn.dataset.opAction, btn.dataset.opId, btn);
  });

  bindQueueEvents();
}

async function init() {
  bindEvents();
  addLog("演练台页面已加载，正在连接 Flask API…", "info");
  await refreshState();
  await refreshData();
  setInterval(refreshState, 1500);
  setInterval(refreshData, 3000);
}

document.addEventListener("DOMContentLoaded", init);
