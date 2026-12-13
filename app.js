(() => {
  'use strict';

  // ---------- config ----------
  const MAX_SEC = 60 * 60;       // 1 hour max
  const STEP_SEC = 60;           // +/- 1 minute
  const DEFAULT_SEC = 25 * 60;   // loads with 25 min
  const GONG_URL = 'gong.wav';
  const GONG_GAP_SEC = 10;       // silence after each gong before it repeats
  const BASE_TITLE = 'Timer';

  // ---------- elements ----------
  const $ = (id) => document.getElementById(id);
  const app = $('app');
  const timeEl = $('time');
  const hintEl = $('hint');
  const ringFg = $('ring-fg');
  const toggleBtn = $('toggle');
  const presetBtns = [...document.querySelectorAll('[data-min]')];

  // ---------- state ----------
  let state = 'idle';            // idle | running | ringing
  let remainingMs = DEFAULT_SEC * 1000;
  let totalMs = remainingMs;     // ring reference (full circle)
  let baselineSec = DEFAULT_SEC; // value restored after the gong is dismissed
  let endAt = 0;
  let ticker = null;
  let swallowClicksUntil = 0;

  const clampSec = (s) => Math.max(0, Math.min(MAX_SEC, s));
  const fmt = (ms) => {
    const s = Math.ceil(ms / 1000);
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  };

  // =====================================================================
  //  Audio
  // =====================================================================
  const ring = new Audio();      // gong (+ silent gap, looped natively)
  ring.preload = 'auto';
  ring.loop = true;
  let manualLoop = false;        // fallback when the wav can't be re-encoded
  let manualTimer = 0;

  const keepalive = new Audio(); // inaudible loop that keeps the page "playing" in the background
  keepalive.loop = true;
  keepalive.setAttribute('playsinline', '');

  function wavBlob(dataBytes, fmtChunk, extraSilenceBytes) {
    const dataLen = dataBytes.length + extraSilenceBytes;
    const out = new Uint8Array(12 + 8 + fmtChunk.length + 8 + dataLen);
    const dv = new DataView(out.buffer);
    const tag = (o, s) => { for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i); };
    tag(0, 'RIFF'); dv.setUint32(4, out.length - 8, true); tag(8, 'WAVE');
    tag(12, 'fmt '); dv.setUint32(16, fmtChunk.length, true); out.set(fmtChunk, 20);
    const d = 20 + fmtChunk.length;
    tag(d, 'data'); dv.setUint32(d + 4, dataLen, true); out.set(dataBytes, d + 8);
    return new Blob([out], { type: 'audio/wav' });
  }

  function parseWav(buf) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    const id = (o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
    if (id(0) !== 'RIFF' || id(8) !== 'WAVE') throw new Error('not a wav');
    let o = 12, fmtChunk = null, data = null;
    while (o + 8 <= u8.length) {
      const name = id(o), size = dv.getUint32(o + 4, true);
      if (name === 'fmt ') fmtChunk = u8.slice(o + 8, o + 8 + size);
      if (name === 'data') { data = u8.slice(o + 8, Math.min(o + 8 + size, u8.length)); break; }
      o += 8 + size + (size & 1);
    }
    if (!fmtChunk || !data) throw new Error('bad wav');
    const fdv = new DataView(fmtChunk.buffer, fmtChunk.byteOffset, fmtChunk.byteLength);
    return { fmtChunk, data, byteRate: fdv.getUint32(8, true), blockAlign: fdv.getUint16(12, true) };
  }

  async function prepareAudio() {
    // 1 s of silence for the background keepalive (8-bit mono 8 kHz)
    const sf = new Uint8Array([1,0,1,0, 0x40,0x1f,0,0, 0x40,0x1f,0,0, 1,0, 8,0]); // PCM, mono, 8000 Hz, 8-bit
    keepalive.src = URL.createObjectURL(wavBlob(new Uint8Array(8000).fill(128), sf, 0));

    try {
      const res = await fetch(GONG_URL);
      if (!res.ok) throw new Error(res.status);
      const w = parseWav(await res.arrayBuffer());
      let gap = Math.round(w.byteRate * GONG_GAP_SEC);
      gap -= gap % w.blockAlign;
      const blob = wavBlob(w.data, w.fmtChunk, gap);
      ring.src = URL.createObjectURL(blob);
    } catch (e) {
      // Fallback (e.g. opened from file://): plain wav, repeat via timer after it ends
      manualLoop = true;
      ring.loop = false;
      ring.src = GONG_URL;
    }
  }
  ring.addEventListener('ended', () => {
    if (manualLoop && state === 'ringing') {
      manualTimer = setTimeout(() => { if (state === 'ringing') { ring.currentTime = 0; ring.play().catch(() => {}); } }, GONG_GAP_SEC * 1000);
    }
  });

  // Browsers only allow audio after a user gesture. Called from the Play press:
  // briefly start the gong element muted so it can ring later from the background.
  let unlocked = false;
  function unlockAudio() {
    if (unlocked) return;
    unlocked = true;
    ring.muted = true;
    const p = ring.play();
    const done = () => { ring.pause(); ring.currentTime = 0; ring.muted = false; };
    if (p && p.then) p.then(done).catch(() => { ring.muted = false; unlocked = false; }); else done();
  }

  // =====================================================================
  //  Wake lock, notifications, media session
  // =====================================================================
  let wakeLock = null;
  async function acquireWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (_) { /* denied or unsupported */ }
  }
  function releaseWakeLock() {
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  }

  let askedNotify = false;
  function maybeAskNotifications() {
    if (askedNotify || !('Notification' in window)) return;
    askedNotify = true;
    if (Notification.permission === 'default') {
      try { Notification.requestPermission(); } catch (_) {}
    }
  }
  async function showNotification() {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const opts = { body: 'Tap to stop the timer.', tag: 'timer-done', requireInteraction: true, icon: 'icon-192.png', badge: 'icon-192.png' };
    try {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      if (reg) await reg.showNotification("Time's up", opts);
      else new Notification("Time's up", opts);
    } catch (_) {}
  }
  async function closeNotifications() {
    try {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      if (reg) (await reg.getNotifications({ tag: 'timer-done' })).forEach((n) => n.close());
    } catch (_) {}
  }

  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: BASE_TITLE, artist: 'Countdown', artwork: [{ src: 'icon-192.png', sizes: '192x192', type: 'image/png' }, { src: 'icon-512.png', sizes: '512x512', type: 'image/png' }] });
      navigator.mediaSession.setActionHandler('play', () => { if (state === 'idle') start(); else if (state === 'ringing') dismiss(); });
      navigator.mediaSession.setActionHandler('pause', () => { if (state === 'running') pause(); else if (state === 'ringing') dismiss(); });
      navigator.mediaSession.setActionHandler('stop', () => { if (state === 'running') pause(); else if (state === 'ringing') dismiss(); });
    } catch (_) {}
  }
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state === 'idle' ? 'paused' : 'playing';
      if (navigator.mediaSession.metadata) navigator.mediaSession.metadata.title = state === 'ringing' ? "Time's up" : fmt(remainingMs);
    } catch (_) {}
  }

  // =====================================================================
  //  Ticking (a Worker is not throttled like main-thread timers in background tabs)
  // =====================================================================
  let worker = null;
  function startTicker() {
    stopTicker();
    try {
      worker = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),200)'], { type: 'text/javascript' })));
      worker.onmessage = tick;
    } catch (_) {
      ticker = setInterval(tick, 200);
    }
  }
  function stopTicker() {
    if (worker) { worker.terminate(); worker = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  function tick() {
    if (state !== 'running') return;
    remainingMs = Math.max(0, endAt - Date.now());
    if (remainingMs <= 0) return finish();
    render();
  }

  // =====================================================================
  //  Actions
  // =====================================================================
  function start() {
    if (state !== 'idle' || remainingMs <= 0) return;
    unlockAudio();
    maybeAskNotifications();
    endAt = Date.now() + remainingMs;
    state = 'running';
    keepalive.play().catch(() => {});
    acquireWakeLock();
    startTicker();
    render();
  }

  function pause() {
    if (state !== 'running') return;
    remainingMs = Math.max(0, endAt - Date.now());
    state = 'idle';
    stopTicker();
    keepalive.pause();
    releaseWakeLock();
    render();
  }

  function finish() {
    state = 'ringing';
    remainingMs = 0;
    stopTicker();
    keepalive.pause();
    releaseWakeLock();
    ring.muted = false;
    ring.currentTime = 0;
    ring.play().catch(() => {});
    if (document.hidden) showNotification();
    render();
  }

  function dismiss() {
    if (state !== 'ringing') return;
    clearTimeout(manualTimer);
    ring.pause();
    ring.currentTime = 0;
    state = 'idle';
    remainingMs = baselineSec * 1000;
    totalMs = remainingMs;
    closeNotifications();
    render();
  }

  function toggle() {
    if (state === 'running') pause();
    else if (state === 'idle') start();
  }

  // Set an absolute time (seconds). While running, the countdown continues from the new value.
  function setSeconds(sec) {
    if (state === 'ringing') return;
    sec = clampSec(sec);
    baselineSec = sec;
    remainingMs = sec * 1000;
    totalMs = remainingMs;
    if (state === 'running') {
      if (sec === 0) { pause(); return; }
      endAt = Date.now() + remainingMs;
    }
    render();
  }

  function adjust(deltaSec) {
    if (state === 'ringing') return;
    const current = state === 'running' ? Math.max(0, endAt - Date.now()) / 1000 : remainingMs / 1000;
    setSeconds(Math.round(current) + deltaSec);
  }

  // =====================================================================
  //  Render
  // =====================================================================
  function render() {
    app.dataset.state = state;
    const text = fmt(remainingMs);
    timeEl.textContent = text;

    const frac = totalMs > 0 ? Math.max(0, Math.min(1, remainingMs / totalMs)) : 0;
    ringFg.style.strokeDashoffset = String(frac - 1);
    ringFg.style.opacity = state === 'ringing' || frac === 0 ? '0' : '';

    toggleBtn.setAttribute('aria-label', state === 'running' ? 'Pause' : 'Play');
    toggleBtn.disabled = state === 'idle' && remainingMs <= 0;
    toggleBtn.style.opacity = toggleBtn.disabled ? '.4' : '';

    const paused = state === 'idle' && remainingMs !== baselineSec * 1000 && remainingMs > 0;
    hintEl.textContent = state === 'ringing' ? "Time's up" : paused ? 'Paused' : ' ';

    const activeMin = state === 'idle' && remainingMs === baselineSec * 1000 ? baselineSec : (state === 'running' ? baselineSec : -1);
    presetBtns.forEach((b) => b.classList.toggle('active', Number(b.dataset.min) * 60 === activeMin));

    document.title =
      state === 'running' ? `${text} · ${BASE_TITLE}` :
      state === 'ringing' ? `⏰ Time's up!` :
      paused ? `⏸ ${text} · ${BASE_TITLE}` : BASE_TITLE;

    updateMediaSession();
  }

  // =====================================================================
  //  Input
  // =====================================================================
  $('inc').addEventListener('click', () => adjust(+STEP_SEC));
  $('dec').addEventListener('click', () => adjust(-STEP_SEC));
  toggleBtn.addEventListener('click', toggle);
  presetBtns.forEach((b) => b.addEventListener('click', () => setSeconds(Number(b.dataset.min) * 60)));

  // While ringing, the first input of any kind stops the gong and is otherwise swallowed.
  const stopOnInput = (e) => {
    if (state !== 'ringing') return;
    if (e.type === 'keydown' && ['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    swallowClicksUntil = performance.now() + 500;
    dismiss();
  };
  ['pointerdown', 'touchstart', 'keydown', 'wheel'].forEach((t) =>
    window.addEventListener(t, stopOnInput, { capture: true, passive: false }));
  window.addEventListener('click', (e) => {
    if (performance.now() < swallowClicksUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) toggle(); return; }
    if (e.code === 'ArrowUp' || e.code === 'ArrowRight') { e.preventDefault(); adjust(+STEP_SEC); return; }
    if (e.code === 'ArrowDown' || e.code === 'ArrowLeft') { e.preventDefault(); adjust(-STEP_SEC); return; }
    const m = /^(?:Numpad|Digit)([0-6])$/.exec(e.code);
    if (m) { e.preventDefault(); setSeconds(Number(m[1]) * 600); }
  });
  // Stop a focused button from also "clicking" when Space is released.
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') e.preventDefault(); });

  // Mouse wheel: up = +1 min, down = -1 min
  let wheelAcc = 0, wheelLast = 0;
  window.addEventListener('wheel', (e) => {
    if (state === 'ringing') return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    wheelAcc += e.deltaY * unit;
    const now = performance.now();
    if (Math.abs(wheelAcc) >= 40 && now - wheelLast > 70) {
      adjust(wheelAcc < 0 ? +STEP_SEC : -STEP_SEC);
      wheelAcc = 0;
      wheelLast = now;
    }
  }, { passive: false });

  // Re-sync and re-acquire the wake lock when returning to the page.
  document.addEventListener('visibilitychange', () => {
    if (state === 'running') { tick(); if (!document.hidden) acquireWakeLock(); }
    // if the gong was blocked while hidden, try again now
    if (state === 'ringing' && ring.paused) ring.play().catch(() => {});
  });

  // =====================================================================
  //  Init
  // =====================================================================
  prepareAudio();
  setupMediaSession();
  render();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
