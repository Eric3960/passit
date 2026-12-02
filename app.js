/* 隨手傳 PassIt — 免帳號、跨網路的瀏覽器 P2P 傳檔
 * 連線：PeerJS（WebRTC DataChannel）；信令：PeerJS 公共雲端伺服器 0.peerjs.com
 * NAT 穿越：Google STUN；直連失敗時改走 PeerJS 公共 TURN 中繼
 */
(() => {
  "use strict";

  const PREFIX = "passit-tw-";
  const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // 去掉易混淆的 i l o 0 1
  const STUN_SERVERS = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
  const CONNECT_TIMEOUT = 20000;
  // 傳送緩衝（背壓控制）：bufferedAmount 超過上限就暫停送出，降到下限再繼續。
  // fixed：固定 4 MB／1 MB（第一版）；bdp（預設）：依頻寬延遲乘積自動調整，避免多送的資料只是在佇列排隊。
  const FIXED_HIGH = 4 * 1024 * 1024, FIXED_LOW = 1 * 1024 * 1024;
  const BDP_MULT = 4, BDP_FLOOR = 256 * 1024, BDP_CEIL = 4 * 1024 * 1024;

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const forceRelay = params.get("relay") === "1";
  const bufMode = params.get("buf") === "fixed" ? "fixed" : "bdp";
  const targetCode = (params.get("to") || "").toLowerCase().trim();

  const state = {
    peer: null, code: "", conn: null, pc: null, dc: null,
    connectStart: 0, iceServers: STUN_SERVERS, hasTurn: false, connectTimer: null, setupMs: null, path: "—", pathKind: "",
    lastBytes: 0, lastTs: 0, totalBytes: 0,
    highWater: bufMode === "fixed" ? FIXED_HIGH : BDP_FLOOR, minRtt: null, rateEwma: 0,
    pendingShare: null, sendQueue: [], sending: false, incoming: null, pendingAcks: new Map(),
    logs: [], samples: [], iceEvents: [], statsTimer: null, chart: null, pageStart: performance.now(),
  };

  /* ---------- 小工具 ---------- */
  const randCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => ALPHABET[b % ALPHABET.length]).join("");
  const fmtBytes = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(2)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
  const fmtMbps = (bytes, ms) => ms > 0 ? (bytes * 8 / ms / 1000) : 0;
  const now = () => performance.now();
  const clock = () => new Date().toLocaleTimeString("zh-TW", { hour12: false });
  const setStatus = (msg, err = false) => { const el = $("pairStatus"); el.textContent = msg; el.classList.toggle("err", err); };
  const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* ---------- TURN 中繼設定（config.js） ---------- */
  async function loadIceServers() {
    const cfg = window.PASSIT_CONFIG || {};
    const servers = [...STUN_SERVERS];
    if (Array.isArray(cfg.turn) && cfg.turn.length) servers.push(...cfg.turn);
    if (cfg.meteredDomain && cfg.meteredApiKey) {
      try {
        const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 4000);
        const r = await fetch(`https://${cfg.meteredDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(cfg.meteredApiKey)}`, { signal: ctl.signal });
        clearTimeout(tm);
        if (r.ok) servers.push(...(await r.json()).filter((x) => String(x.urls).startsWith("turn")));
      } catch (_) { /* 取不到就只用 STUN */ }
    }
    state.iceServers = servers;
    state.hasTurn = servers.some((x) => [].concat(x.urls).some((u) => String(u).startsWith("turn")));
  }

  /* ---------- 初始化 Peer ---------- */
  function createPeer() {
    state.code = randCode();
    const peer = new Peer(PREFIX + state.code, {
      debug: 1,
      config: { iceServers: state.iceServers, iceTransportPolicy: forceRelay && state.hasTurn ? "relay" : "all" },
    });
    state.peer = peer;

    peer.on("open", () => {
      const ms = Math.round(now() - state.pageStart);
      $("myCode").textContent = state.code;
      renderQR();
      state.iceEvents.push({ t: clock(), e: `信令伺服器連線完成 ${ms} ms` });
      if (forceRelay && !state.hasTurn) { setStatus("尚未設定 TURN 中繼伺服器，無法使用強制中繼模式（見 config.js）", true); return; }
      if (targetCode) connectTo(targetCode);
      else setStatus(forceRelay ? "等待連線中（強制中繼模式）" : "等待連線中…");
    });
    peer.on("connection", (conn) => {
      if (state.conn) state.conn.close();
      state.connectStart = now();
      setupConnection(conn);
    });
    peer.on("disconnected", () => { setStatus("與配對伺服器斷線，重新連線中…", true); try { peer.reconnect(); } catch (_) {} });
    peer.on("error", (err) => {
      if (err.type === "unavailable-id") { peer.destroy(); createPeer(); return; }
      if (err.type === "peer-unavailable") { setStatus("找不到這個代碼，請確認對方頁面還開著", true); return; }
      setStatus(`連線錯誤：${err.type}`, true);
    });
  }

  function renderQR() {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set("to", state.code);
    if (forceRelay) url.searchParams.set("relay", "1");
    const qr = qrcode(0, "M");
    qr.addData(url.toString());
    qr.make();
    $("qr").innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true, alt: "配對 QR code" });
  }

  function connectTo(code) {
    code = code.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (code.length !== 6) { setStatus("代碼是 6 碼英數字", true); return; }
    if (code === state.code) { setStatus("這是你自己的代碼喔", true); return; }
    setStatus(`正在連線到 ${code}…`);
    state.connectStart = now();
    const conn = state.peer.connect(PREFIX + code, { reliable: true, serialization: "raw" });
    setupConnection(conn);
    clearTimeout(state.connectTimer);
    state.connectTimer = setTimeout(() => {
      if (state.conn === conn && !conn.open) {
        conn.close(); state.conn = null;
        state.iceEvents.push({ t: clock(), e: "連線逾時：P2P 打洞失敗" });
        setStatus(state.hasTurn
          ? "連線失敗：直連與中繼都不通，請換個網路再試"
          : "直連失敗：雙方網路的 NAT／防火牆太嚴格，且未設定 TURN 中繼。可改用手機熱點，或讓兩台裝置連同一個網路再試。", true);
      }
    }, CONNECT_TIMEOUT);
  }

  /* ---------- 連線建立 ---------- */
  function setupConnection(conn) {
    state.conn = conn;
    conn.on("open", () => {
      clearTimeout(state.connectTimer);
      state.setupMs = Math.round(now() - state.connectStart);
      state.iceEvents.push({ t: clock(), e: `連線建立（對方 ${conn.peer.replace(PREFIX, "")}），耗時 ${state.setupMs} ms` });
      state.loggedPath = "";
      state.dc = conn.dataChannel;
      state.dc.binaryType = "arraybuffer";
      state.minRtt = null; state.rateEwma = 0;
      setHighWater(bufMode === "fixed" ? FIXED_HIGH : BDP_FLOOR);
      state.pc = conn.peerConnection;
      state.pc.addEventListener("iceconnectionstatechange", () => {
        state.iceEvents.push({ t: clock(), e: `ICE 狀態：${state.pc.iceConnectionState}` });
      });
      $("peerCode").textContent = conn.peer.replace(PREFIX, "");
      $("sSetup").textContent = `${state.setupMs} ms`;
      $("pairing").classList.add("hidden");
      $("transfer").classList.remove("hidden");
      $("diag").classList.remove("hidden");
      state.lastBytes = 0; state.lastTs = now(); state.totalBytes = 0;
      initChart();
      flushShared();
      clearInterval(state.statsTimer);
      state.statsTimer = setInterval(pollStats, 1000);
      pollStats();
    });
    conn.on("data", onData);
    conn.on("close", onClosed);
    conn.on("error", (e) => setStatus(`傳輸錯誤：${e.type || e}`, true));
  }

  function onClosed() {
    clearInterval(state.statsTimer);
    state.conn = null; state.dc = null; state.pc = null;
    state.sendQueue = []; state.sending = false; state.incoming = null;
    $("transfer").classList.add("hidden");
    $("pairing").classList.remove("hidden");
    document.body.classList.remove("joining");
    setStatus("連線已中斷。可以重新掃描或輸入代碼。", true);
  }

  /* ---------- 連線診斷：讀 WebRTC getStats ---------- */
  async function pollStats() {
    if (!state.pc) return;
    let report;
    try { report = await state.pc.getStats(); } catch (_) { return; }
    let pair = null;
    report.forEach((r) => {
      if (r.type === "transport" && r.selectedCandidatePairId) pair = report.get(r.selectedCandidatePairId);
    });
    if (!pair) report.forEach((r) => { if (r.type === "candidate-pair" && (r.selected || (r.nominated && r.state === "succeeded"))) pair = r; });
    if (!pair) return;
    const local = report.get(pair.localCandidateId) || {};
    const remote = report.get(pair.remoteCandidateId) || {};
    const lt = local.candidateType, rt = remote.candidateType;
    let path, kind;
    if (lt === "relay" || rt === "relay") { path = "TURN 中繼"; kind = "relay"; }
    else if (lt === "host" && rt === "host") { path = "區網直連"; kind = "direct"; }
    else if (lt === "srflx" || rt === "srflx") { path = "P2P 直連（NAT 穿越）"; kind = "direct"; }
    else { path = "P2P 直連"; kind = "direct"; } // prflx：可能是同網段（mDNS 隱藏位址）或穿越 NAT，無法單憑類型判斷
    state.path = path; state.pathKind = kind;
    if (state.loggedPath !== `${lt}/${rt}`) { state.loggedPath = `${lt}/${rt}`; state.iceEvents.push({ t: clock(), e: `連線路徑：${path}（本機 ${lt} / 對方 ${rt}，${(local.protocol || "").toUpperCase()}）` }); }

    const t = now();
    const bytes = (pair.bytesSent || 0) + (pair.bytesReceived || 0);
    const rate = state.lastTs ? fmtMbps(Math.max(0, bytes - state.lastBytes), t - state.lastTs) : 0;
    state.lastBytes = bytes; state.lastTs = t; state.totalBytes = bytes;
    const rtt = pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null;
    const proto = (local.relayProtocol ? `${(local.protocol || "").toUpperCase()}／中繼 ${local.relayProtocol.toUpperCase()}` : (local.protocol || "—").toUpperCase());

    const badge = $("pathBadge");
    badge.textContent = path; badge.className = `badge ${kind}`;
    $("sPath").textContent = path;
    $("sProto").textContent = proto;
    $("sRtt").textContent = rtt != null ? `${rtt.toFixed(0)} ms` : "—";
    $("sRate").textContent = `${rate.toFixed(2)} Mbps`;
    $("sBytes").textContent = fmtBytes(bytes);
    $("candDetail").textContent = `本機候選：${lt || "?"}（${local.networkType || local.protocol || ""}）　對方候選：${rt || "?"}　${forceRelay ? "｜已開啟強制中繼" : ""}`;

    updateBdp(rate, rtt);
    const queued = state.dc ? state.dc.bufferedAmount : 0;
    $("sBuf").textContent = `${Math.round(state.highWater / 1024)} KB`;
    state.samples.push({ time: clock(), path, cand: `${lt || "?"}/${rt || "?"}`, rttMs: rtt != null ? +rtt.toFixed(1) : "", mbps: +rate.toFixed(3), bytes, bufKb: Math.round(state.highWater / 1024), queuedKb: Math.round(queued / 1024) });
    pushChart(rate, rtt);
  }

  function lineChart(canvas, color, fill) {
    return new Chart(canvas, {
      type: "line",
      data: { labels: [], datasets: [{ data: [], borderColor: color, borderWidth: 2, backgroundColor: fill, fill: !!fill, tension: .3, pointRadius: 0, pointHoverRadius: 4, spanGaps: true }] },
      options: {
        animation: false, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
        scales: {
          x: { ticks: { maxTicksLimit: 5, color: "#5d6f78" }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { color: "#5d6f78", maxTicksLimit: 5 }, grid: { color: "#e8eeec" } },
        },
        plugins: { legend: { display: false } },
      },
    });
  }
  function initChart() {
    if (state.chart) state.chart.forEach((c) => c.destroy());
    state.chart = [lineChart($("chartRate"), "#0D9488", "rgba(13,148,136,.12)"), lineChart($("chartRtt"), "#D97706", null)];
  }
  function pushChart(rate, rtt) {
    if (!state.chart) return;
    const t = clock();
    [[state.chart[0], +rate.toFixed(2)], [state.chart[1], rtt != null ? +rtt.toFixed(0) : null]].forEach(([c, v]) => {
      c.data.labels.push(t); c.data.datasets[0].data.push(v);
      if (c.data.labels.length > 60) { c.data.labels.shift(); c.data.datasets[0].data.shift(); }
      c.update();
    });
  }

  /* ---------- 傳送 ---------- */
  function sendJSON(obj) { state.dc && state.dc.readyState === "open" && state.dc.send(JSON.stringify(obj)); }

  function setHighWater(high) {
    state.highWater = high;
    if (state.dc) state.dc.bufferedAmountLowThreshold = bufMode === "fixed" ? FIXED_LOW : Math.floor(high / 4);
  }

  // BDP ≈ 頻寬 × 最小 RTT（講義 03 p142）；緩衝上限取 BDP 的數倍，並限制在 256 KB～4 MB
  function updateBdp(rateMbps, rttMs) {
    if (bufMode === "fixed") return;
    if (rttMs != null && rttMs > 0) state.minRtt = state.minRtt == null ? rttMs : Math.min(state.minRtt, rttMs);
    if (rateMbps > 0.5) state.rateEwma = state.rateEwma ? state.rateEwma * 0.7 + rateMbps * 0.3 : rateMbps;
    if (!state.rateEwma || state.minRtt == null) return;
    const bdp = (state.rateEwma * 1e6 / 8) * (state.minRtt / 1000);
    setHighWater(Math.round(Math.min(BDP_CEIL, Math.max(BDP_FLOOR, bdp * BDP_MULT))));
  }

  function waitDrain() {
    return new Promise((resolve) => {
      if (!state.dc || state.dc.bufferedAmount < state.highWater) return resolve();
      const h = () => { state.dc && state.dc.removeEventListener("bufferedamountlow", h); resolve(); };
      state.dc.addEventListener("bufferedamountlow", h);
    });
  }

  function enqueueFiles(files) {
    for (const f of files) state.sendQueue.push(f);
    if (!state.sending) runQueue();
  }

  async function runQueue() {
    state.sending = true;
    while (state.sendQueue.length && state.dc) {
      const file = state.sendQueue.shift();
      try { await sendFile(file); } catch (e) { console.error(e); }
    }
    state.sending = false;
  }

  async function sendFile(file) {
    const id = randCode();
    const maxMsg = (state.pc && state.pc.sctp && state.pc.sctp.maxMessageSize) || 65536;
    const CHUNK = Math.min(64 * 1024, maxMsg);
    const ui = addItem({ dir: "out", name: file.name, size: file.size });
    const t0 = now();
    state.pendingAcks.set(id, { t0, file, ui, path: state.path });
    sendJSON({ t: "meta", id, name: file.name, size: file.size, mime: file.type || "application/octet-stream" });
    let off = 0;
    while (off < file.size) {
      if (!state.dc || state.dc.readyState !== "open") throw new Error("channel closed");
      await waitDrain();
      const buf = await file.slice(off, off + CHUNK).arrayBuffer();
      state.dc.send(buf);
      off += buf.byteLength;
      ui.progress(off / file.size, `已送出 ${fmtBytes(off)} / ${fmtBytes(file.size)}`);
    }
    sendJSON({ t: "end", id });
    ui.progress(1, "等待對方確認…");
  }

  function sendText(text) {
    const id = randCode();
    sendJSON({ t: "text", id, body: text });
    addItem({ dir: "out", text });
    addLog({ dir: "送出", what: "文字", size: new Blob([text]).size, ms: null, path: state.path });
  }

  function makeTestFile(mb) {
    const size = mb * 1024 * 1024;
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i += 65536) crypto.getRandomValues(data.subarray(i, Math.min(i + 65536, size)));
    return new File([data], `test-${mb}MB.bin`, { type: "application/octet-stream" });
  }

  /* ---------- 接收 ---------- */
  function onData(data) {
    if (typeof data === "string") {
      let msg; try { msg = JSON.parse(data); } catch (_) { return; }
      handleControl(msg);
    } else {
      const inc = state.incoming; if (!inc) return;
      const buf = data instanceof ArrayBuffer ? data : data.buffer || data;
      inc.chunks.push(buf);
      inc.received += buf.byteLength;
      if (now() - inc.lastUi > 100) { inc.lastUi = now(); inc.ui.progress(inc.received / inc.size, `已收到 ${fmtBytes(inc.received)} / ${fmtBytes(inc.size)}`); }
    }
  }

  function handleControl(msg) {
    switch (msg.t) {
      case "meta":
        state.incoming = { ...msg, chunks: [], received: 0, t0: now(), lastUi: 0, ui: addItem({ dir: "in", name: msg.name, size: msg.size }) };
        break;
      case "end": {
        const inc = state.incoming; if (!inc || inc.id !== msg.id) return;
        const ms = now() - inc.t0;
        const blob = new Blob(inc.chunks, { type: inc.mime });
        state.incoming = null;
        inc.ui.done(blob, inc.name, `${fmtBytes(inc.size)}　${(ms / 1000).toFixed(2)} 秒　${fmtMbps(inc.size, ms).toFixed(2)} Mbps`);
        addLog({ dir: "收到", what: inc.name, size: inc.size, ms, path: state.path });
        sendJSON({ t: "ack", id: msg.id, ok: inc.received === inc.size });
        break;
      }
      case "ack": {
        const p = state.pendingAcks.get(msg.id); if (!p) return;
        state.pendingAcks.delete(msg.id);
        const ms = now() - p.t0;
        p.ui.finish(`${msg.ok ? "✓ 對方已收到" : "⚠ 大小不符"}　${(ms / 1000).toFixed(2)} 秒　${fmtMbps(p.file.size, ms).toFixed(2)} Mbps`);
        addLog({ dir: "送出", what: p.file.name, size: p.file.size, ms, path: state.path });
        break;
      }
      case "text":
        addItem({ dir: "in", text: msg.body });
        addLog({ dir: "收到", what: "文字", size: new Blob([msg.body]).size, ms: null, path: state.path });
        break;
    }
  }

  /* ---------- 畫面元件 ---------- */
  function addItem({ dir, name, size, text }) {
    const li = document.createElement("li");
    li.className = "item";
    const arrow = dir === "out" ? "⬆️" : "⬇️";
    if (text != null) {
      const isUrl = /^https?:\/\/\S+$/.test(text.trim());
      li.innerHTML = `<span class="dir">${arrow}</span><div class="name">${dir === "out" ? "送出文字" : "收到文字"}</div><button class="ghost copy" type="button">複製</button>
        <div class="textbody">${isUrl ? `<a href="${escapeHtml(text.trim())}" target="_blank" rel="noopener">${escapeHtml(text)}</a>` : escapeHtml(text)}</div>`;
      li.querySelector(".copy").onclick = () => navigator.clipboard && navigator.clipboard.writeText(text);
      $("items").prepend(li);
      return {};
    }
    li.innerHTML = `<span class="dir">${arrow}</span><div><div class="name"></div><div class="meta"></div><div class="bar"><i></i></div></div><span class="act"></span>`;
    li.querySelector(".name").textContent = name;
    li.querySelector(".meta").textContent = fmtBytes(size);
    $("items").prepend(li);
    const bar = li.querySelector(".bar > i"), meta = li.querySelector(".meta"), act = li.querySelector(".act");
    return {
      progress(p, m) { bar.style.width = `${(p * 100).toFixed(1)}%`; meta.textContent = m; },
      finish(m) { bar.style.width = "100%"; meta.textContent = m; },
      done(blob, fname, m) {
        bar.style.width = "100%"; meta.textContent = m;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a"); a.href = url; a.download = fname; a.textContent = "下載";
        act.appendChild(a);
        if (blob.type.startsWith("image/")) { const img = document.createElement("img"); img.className = "preview"; img.src = url; img.alt = fname; li.appendChild(img); }
      },
    };
  }

  function addLog({ dir, what, size, ms, path }) {
    const row = { time: clock(), dir, what, size, ms: ms == null ? "" : Math.round(ms), mbps: ms ? +fmtMbps(size, ms).toFixed(2) : "", path, relayForced: forceRelay, bufMode };
    state.logs.push(row);
    const tr = document.createElement("tr");
    [row.time, dir, what, fmtBytes(size), ms ? `${(ms / 1000).toFixed(2)} s` : "—", ms ? `${row.mbps} Mbps` : "—", path].forEach((v) => {
      const td = document.createElement("td"); td.textContent = v; tr.appendChild(td);
    });
    $("logTable").querySelector("tbody").prepend(tr);
  }

  function downloadCSV() {
    const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const lines = [`# 隨手傳 PassIt 實驗紀錄　匯出時間 ${new Date().toLocaleString("zh-TW", { hour12: false })}　${navigator.userAgent}`, "", "# 傳輸紀錄", "time,direction,item,bytes,ms,mbps,path,forced_relay,buffer_mode"];
    state.logs.forEach((r) => lines.push([r.time, r.dir, r.what, r.size, r.ms, r.mbps, r.path, r.relayForced, r.bufMode].map(q).join(",")));
    lines.push("", "# 每秒取樣", "time,path,candidates(local/remote),rtt_ms,mbps,total_bytes,buffer_limit_kb,queued_kb");
    state.samples.forEach((s) => lines.push([s.time, s.path, s.cand, s.rttMs, s.mbps, s.bytes, s.bufKb, s.queuedKb].map(q).join(",")));
    lines.push("", "# 事件", "time,event");
    state.iceEvents.forEach((e) => lines.push([e.t, e.e].map(q).join(",")));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `passit-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.csv`;
    a.click();
  }

  /* ---------- 事件綁定 ---------- */
  if (targetCode) document.body.classList.add("joining");
  $("sBufMode").textContent = bufMode === "fixed" ? "（固定 4 MB，對照組）" : "（依 BDP 自動調整：頻寬 × 最小 RTT × 4，範圍 256 KB～4 MB）";
  $("forceRelay").checked = forceRelay;
  $("forceRelay").addEventListener("change", (e) => {
    const u = new URL(location.href);
    if (e.target.checked) u.searchParams.set("relay", "1"); else u.searchParams.delete("relay");
    u.searchParams.delete("to");
    location.href = u.toString();
  });
  $("joinForm").addEventListener("submit", (e) => { e.preventDefault(); connectTo($("joinInput").value); });
  $("fileInput").addEventListener("change", (e) => { enqueueFiles([...e.target.files]); e.target.value = ""; });
  const dz = $("dropZone");
  ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
  dz.addEventListener("drop", (e) => enqueueFiles([...e.dataTransfer.files]));
  $("textForm").addEventListener("submit", (e) => { e.preventDefault(); const v = $("textInput").value; if (v.trim()) { sendText(v); $("textInput").value = ""; } });
  $("testBtn").addEventListener("click", () => enqueueFiles([makeTestFile(+$("testSize").value)]));
  $("disconnectBtn").addEventListener("click", () => state.conn && state.conn.close());
  $("csvBtn").addEventListener("click", downloadCSV);

  // 給自動化測試讀取狀態用
  window.__passit = state;

  /* ---------- PWA：安裝與「分享到隨手傳」 ---------- */
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  let installEvt = null;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; $("installBtn").classList.remove("hidden"); });
  $("installBtn").addEventListener("click", async () => {
    if (!installEvt) return;
    installEvt.prompt(); await installEvt.userChoice; installEvt = null; $("installBtn").classList.add("hidden");
  });
  window.addEventListener("appinstalled", () => $("installBtn").classList.add("hidden"));

  // 從 Android 分享選單進來：讀出 Service Worker 暫存的檔案，連線後自動送出
  async function loadShared() {
    if (params.get("shared") !== "1" || !("caches" in window)) return;
    history.replaceState(null, "", location.pathname);
    try {
      const cache = await caches.open("passit-share");
      const metaRes = await cache.match("./shared/meta");
      if (!metaRes) return;
      const meta = await metaRes.json();
      const files = [];
      for (let i = 0; i < meta.files.length; i++) {
        const res = await cache.match(`./shared/${i}`);
        if (res) files.push(new File([await res.blob()], meta.files[i].name, { type: meta.files[i].type }));
      }
      state.pendingShare = { files, text: meta.text || "" };
      for (const key of await cache.keys()) await cache.delete(key);
      const parts = [];
      if (files.length) parts.push(`${files.length} 個檔案`);
      if (state.pendingShare.text) parts.push("一段文字");
      const b = $("shareBanner");
      b.textContent = `已準備好要分享的${parts.join("和")}。輸入電腦上的 6 碼代碼連線後，會自動送出。`;
      b.classList.remove("hidden");
    } catch (_) { /* 讀取失敗就當作沒有分享內容 */ }
  }
  function flushShared() {
    const p = state.pendingShare; if (!p) return;
    state.pendingShare = null;
    $("shareBanner").classList.add("hidden");
    if (p.text) sendText(p.text);
    if (p.files.length) enqueueFiles(p.files);
  }

  loadShared();
  loadIceServers().then(createPeer);
})();
