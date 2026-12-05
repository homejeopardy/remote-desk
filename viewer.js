// Viewer website: shows the Mac's screen and sends mouse/keyboard back.
(function () {
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const FORCE_RELAY = params.get('relay') === '1';
  const isMacViewer = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const store = {
    get: (k, d) => { try { const v = localStorage.getItem('rdv-' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem('rdv-' + k, JSON.stringify(v)); } catch {} },
    del: k => { try { localStorage.removeItem('rdv-' + k); } catch {} },
  };

  // ---------- join screen ----------
  const saved = store.get('saved', null);
  $('room').value = (location.hash.slice(1) && RD.normRoom(location.hash.slice(1))) || (saved && saved.room) || '';
  $('pass').value = saved ? RD.formatPass(saved.pass) : '';
  $('name').value = store.get('name', '');
  $('remember').checked = !!saved;
  if ($('room').value && !$('pass').value) $('pass').focus(); else if (!$('room').value) $('room').focus();
  $('pass').addEventListener('input', e => {
    const at = e.target.selectionStart === e.target.value.length;
    const f = RD.formatPass(e.target.value);
    if (at && f !== e.target.value) e.target.value = f;
  });
  function joinStatus(text, bad) { $('joinStatus').textContent = text; $('joinStatus').className = 'status' + (bad ? ' bad' : ''); }

  let relay = null, key = null, cid = null, sid = null, room = null, welcomed = false, joinTimer = null;
  $('joinForm').onsubmit = async e => {
    e.preventDefault();
    room = RD.normRoom($('room').value);
    const pass = RD.normPass($('pass').value);
    if (room.length < 4 || pass.length < 8) return joinStatus('Check the room code and passcode.', true);
    store.set('name', $('name').value.trim());
    if ($('remember').checked) store.set('saved', { room, pass }); else store.del('saved');
    $('go').disabled = true;
    joinStatus('Unlocking…');
    key = await RD.deriveKey(room, pass);
    cid = RD.rid();
    welcomed = false;
    if (relay) relay.end();
    joinStatus('Finding the Mac…');
    relay = new RD.Relay({
      role: 'viewer', room, key, cid,
      onStatus: (s, i) => {
        if (s === 'nolib') { $('go').disabled = false; return joinStatus("Couldn't load the connection library. Check the internet, then reload.", true); }
        if (s === 'connected') sayHello();
      },
      onState: st => {
        if (welcomed) { if (st === 'offline') showNote('The Mac went offline. Waiting for it to come back…'); return; }
        if (st === 'badkey') { fail('That passcode doesn\'t match this room. Check it on the Mac.'); }
        else if (st === 'offline') joinStatus('That Mac is offline right now (Remote Desk window closed, or the Mac is asleep). Waiting…');
        else if (st === null) joinStatus('No Mac has used that room code. Check it, or wait…');
      },
      onMessage: m => fromHost(m, 'relay'),
      onChunk: (fid, idx, count, data) => assembler.add(fid, idx, count, data),
    });
    clearTimeout(joinTimer);
    joinTimer = setTimeout(() => { if (!welcomed) joinStatus('Still waiting for the Mac. Is its Remote Desk window open?'); }, 15000);
  };
  function fail(text) {
    $('go').disabled = false; joinStatus(text, true);
    clearTimeout(joinTimer);
    if (relay) { relay.end(); relay = null; }
  }
  function sayHello() {
    if (!relay) return;
    const ua = navigator.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const safari = /Safari/.test(ua) && !/Chrome|Chromium|Edg|Android/.test(ua);
    const mobile = ios || /Android|Mobile/.test(ua) || matchMedia('(pointer: coarse)').matches;
    relay.send('host', { t: 'hello', cid, name: store.get('name', ''), relayOnly: FORCE_RELAY, mobile, h264: ios || safari });
  }
  // keep knocking until the Mac answers (it may come online later)
  setInterval(() => { if (relay && !welcomed && relay.connected) sayHello(); }, 5000);

  // ---------- messages from the Mac ----------
  let host = { allow: true, displays: [], virtual: 0 };
  function fromHost(m, via) {
    if (via === 'relay') {
      if (m.t === 'welcome') {
        const first = !welcomed;
        sid = m.sid; welcomed = true;
        Object.assign(host, { allow: m.allow, displays: m.displays || [], virtual: m.virtual });
        if (first) enterDesk();
        return;
      }
      if (!sid || m.sid !== sid) return;
    }
    lastHeard = Date.now();
    switch (m.t) {
      case 'offer': answer(m.sdp); break;
      case 'ice': if (pc && m.c) pc.addIceCandidate(m.c).catch(() => {}); break;
      case 'mode': setMode(m.mode); break;
      case 'pong': rtt = Date.now() - m.at; renderPill(); break;
      case 'allow': host.allow = m.allow; renderPill(); break;
      case 'displays': host.displays = m.displays || []; host.virtual = m.virtual; renderTargets(); break;
      case 'capture':
        if (!m.ok) showNote("The Mac couldn't share its screen: " + (m.error || 'unknown problem') + '. It may need Screen Recording allowed in System Settings.');
        else hideNote();
        break;
      case 'clip':
        navigator.clipboard.writeText(m.text || '').then(() => flash('Copied the Mac\'s clipboard'), () => { $('typeBox').value = m.text; flash('Your browser blocked the clipboard'); });
        break;
      case 'bye': leave(m.why || 'Disconnected.'); break;
    }
  }
  function send(o) {
    if (dc && dc.readyState === 'open') { dc.send(JSON.stringify(o)); return; }
    if (relay && sid) relay.send('host', Object.assign({ sid }, o), relay.idx);
  }

  // ---------- desk ----------
  let mode = 'connecting', pc = null, dc = null, rtt = null, lastHeard = Date.now(), frames = 0, fps = 0;
  const video = $('video'), canvas = $('canvas'), cctx = canvas.getContext('2d'), stage = $('stage');
  function enterDesk() {
    clearTimeout(joinTimer);
    $('join').hidden = true; $('desk').hidden = false;
    $('go').disabled = false; joinStatus('');
    showNote('Connecting…');
    $('ctrlCmd').checked = store.get('ctrlCmd', !isMacViewer);
    $('quality').value = store.get('quality', 'medium');
    renderTargets();
    sendView();
    stage.focus();
    renderPill();
    addEventListener('beforeunload', warnLeave);
  }
  function warnLeave(e) { if (welcomed) { e.preventDefault(); e.returnValue = ''; } }
  function leave(why) {
    if (welcomed && sid) send({ t: 'bye' });
    welcomed = false; sid = null;
    try { pc && pc.close(); } catch {}
    pc = null; dc = null; mode = 'connecting';
    setTimeout(() => { if (relay) { relay.end(); relay = null; } }, 300);
    removeEventListener('beforeunload', warnLeave);
    if (document.fullscreenElement) document.exitFullscreen();
    video.srcObject = null;
    $('desk').hidden = true; $('join').hidden = false;
    joinStatus(why || '', !!why && why !== 'Disconnected.');
  }
  $('leave').onclick = () => leave('Disconnected.');

  // phones (iPhone in Low Power Mode especially) won't start a video without a tap
  let needTap = false;
  function startVideo() {
    if (!video.srcObject) return;
    video.play().then(() => { if (needTap) { needTap = false; hideNote(); } })
      .catch(() => { needTap = true; showNote('Tap here to show the screen'); });
  }
  // iOS only counts a finished tap (touchend / click) as permission to start video
  function tryStartFromTap() { if (needTap || (mode === 'direct' && video.paused)) startVideo(); }
  stage.addEventListener('touchend', tryStartFromTap, { passive: true });
  stage.addEventListener('click', tryStartFromTap);
  // tapping the status label switches between the direct picture and the relay
  $('pill').addEventListener('click', () => {
    if (!welcomed || mode !== 'direct') return;
    send({ t: 'mode', mode: 'relay' }); setMode('relay');
    flash('Switched to the relay picture (slower, but works everywhere)');
  });
  function setMode(m) {
    if (m === mode) return;
    mode = m;
    if (m === 'relay') {
      if (needTap) { needTap = false; hideNote(); }
      try { pc && pc.close(); } catch {}
      pc = null; dc = null;
      video.hidden = true; canvas.hidden = false;
      send({ t: 'keyframe' });
    } else if (m === 'direct') { video.hidden = false; canvas.hidden = !VIA_CANVAS; }
    renderPill();
  }

  // WebRTC: the Mac offers, we answer
  async function answer(sdp) {
    if (FORCE_RELAY) return;
    try { pc && pc.close(); } catch {}
    pc = new RTCPeerConnection({ iceServers: RD.ICE });
    const mine = pc;
    pc.ontrack = e => {
      video.srcObject = e.streams[0] || new MediaStream([e.track]);
      startVideo();
      try { e.receiver.playoutDelayHint = 0; e.receiver.jitterBufferTarget = 0; } catch {}
    };
    pc.ondatachannel = e => {
      dc = e.channel;
      dc.onopen = () => {
        setMode('direct'); hideNote(); sendView();
        // some phones never decode the direct video: if no picture shows up, use the relay instead
        setTimeout(() => {
          if (pc === mine && mode === 'direct' && !video.paused && !video.videoWidth) { send({ t: 'mode', mode: 'relay' }); setMode('relay'); }
        }, 8000);
      };
      dc.onmessage = ev => { try { fromHost(JSON.parse(ev.data), 'dc'); } catch {} };
      dc.onclose = () => { if (pc === mine && welcomed) setMode('relay'); };
    };
    pc.onicecandidate = e => { if (e.candidate) relay.send('host', { t: 'ice', sid, c: e.candidate.toJSON() }, relay.idx); };
    pc.onconnectionstatechange = () => {
      if (pc !== mine) return;
      if (pc.connectionState === 'failed') { send({ t: 'mode', mode: 'relay' }); setMode('relay'); }
    };
    await pc.setRemoteDescription(sdp);
    const ans = await pc.createAnswer();
    await pc.setLocalDescription(ans);
    relay.send('host', { t: 'answer', sid, sdp: pc.localDescription.toJSON() }, relay.idx);
  }

  // relay frames (when a direct connection isn't possible)
  const assembler = new RD.Assembler(async (fid, jpeg) => {
    send({ t: 'ack', f: fid });
    if (mode !== 'relay') setMode('relay');
    try {
      const bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }));
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
      cctx.drawImage(bmp, 0, 0); bmp.close();
      frames++; hideNote();
    } catch {}
  });
  // iPhone/iPad: iOS decodes the direct video but often won't show the <video> element without a
  // "play" permission it keeps refusing. So there each decoded frame is copied onto the canvas,
  // the same surface the relay draws on, which iOS always shows.
  const VIA_CANVAS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) || params.get('viacanvas') === '1';
  let lastPainted = 0;
  function paintDirect() {
    if (!VIA_CANVAS || mode !== 'direct' || !video.videoWidth) return;
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) { canvas.width = video.videoWidth; canvas.height = video.videoHeight; }
    try { cctx.drawImage(video, 0, 0); lastPainted = Date.now(); } catch { return; }
    canvas.hidden = false;
    if (needTap) { needTap = false; hideNote(); } // the picture is showing, no tap needed
  }
  if (VIA_CANVAS) setInterval(paintDirect, 66); // in case frame callbacks don't come
  if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    const tick = () => { if (mode === 'direct') { frames++; paintDirect(); } video.requestVideoFrameCallback(tick); };
    video.requestVideoFrameCallback(tick);
  }
  setInterval(() => { fps = frames; frames = 0; renderPill(); }, 1000);
  // if direct video plays but is solid black for ~6 s, switch to the relay (which sends plain pictures)
  const probe = document.createElement('canvas'); probe.width = probe.height = 16;
  const pctx = probe.getContext('2d', { willReadFrequently: true });
  let blackChecks = 0;
  setInterval(() => {
    if (!welcomed || mode !== 'direct' || video.paused || !video.videoWidth || fps === 0) { blackChecks = 0; return; }
    try {
      pctx.drawImage(video, 0, 0, 16, 16);
      const d = pctx.getImageData(0, 0, 16, 16).data;
      let max = 0; for (let i = 0; i < d.length; i += 4) max = Math.max(max, d[i], d[i + 1], d[i + 2]);
      blackChecks = max < 10 ? blackChecks + 1 : 0;
    } catch { blackChecks = 0; }
    if (blackChecks >= 3) { blackChecks = 0; send({ t: 'mode', mode: 'relay' }); setMode('relay'); flash('The direct picture was black, so this switched to the relay'); }
  }, 2000);
  setInterval(() => {
    if (!welcomed) return;
    send({ t: 'ping', at: Date.now() });
    if (Date.now() - lastHeard > 25000) showNote('Lost touch with the Mac. Trying to reconnect…');
  }, 3000);

  function renderPill() {
    const p = $('pill');
    const how = mode === 'direct' ? 'Direct' : mode === 'relay' ? 'Relay (slower)' : 'Connecting';
    const bits = [how];
    if (mode !== 'connecting') bits.push(fps + ' fps');
    if (rtt != null) bits.push(rtt + ' ms');
    if (!host.allow) bits.push('view only');
    p.textContent = bits.join(' · ');
    p.className = 'pill ' + (mode === 'direct' ? 'ok' : mode === 'relay' ? 'warn' : '');
  }
  function showNote(t) { $('note').textContent = t; $('note').hidden = false; }
  function hideNote() { $('note').hidden = true; }
  let flashT;
  function flash(t) { showNote(t); clearTimeout(flashT); flashT = setTimeout(hideNote, 1800); }

  // ---------- screen choice ----------
  function renderTargets() {
    const sel = $('target'), cur = sel.value;
    [...sel.options].filter(o => o.value !== 'mirror' && o.value !== 'extend').forEach(o => o.remove());
    for (const d of host.displays) {
      if (d.main || d.virtual) continue;
      const o = document.createElement('option');
      o.value = String(d.id); o.textContent = `Mirror ${d.name} (${d.w}×${d.h})`;
      sel.appendChild(o);
    }
    sel.value = [...sel.options].some(o => o.value === cur) ? cur : 'mirror';
    $('retinaWrap').hidden = sel.value !== 'extend';
  }
  function extendSize() {
    const r = stage.getBoundingClientRect();
    // the new screen matches this window (fills it exactly when full screen)
    const w = document.fullscreenElement ? screen.width : Math.max(800, Math.round(r.width));
    const h = document.fullscreenElement ? screen.height : Math.max(500, Math.round(r.height));
    return { w: w & ~1, h: h & ~1 };
  }
  let lastTarget = 'mirror';
  function sendView() {
    const target = $('target').value, s = extendSize();
    send({ t: 'view', target, quality: $('quality').value, w: s.w, h: s.h, hidpi: $('retina').checked, dropExtend: lastTarget === 'extend' && target !== 'extend' });
    lastTarget = target;
    $('retinaWrap').hidden = target !== 'extend';
  }
  $('target').onchange = () => { sendView(); stage.focus(); };
  $('quality').onchange = () => { store.set('quality', $('quality').value); sendView(); stage.focus(); };
  $('retina').onchange = () => { sendView(); stage.focus(); };
  let resizeT;
  addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (welcomed && $('target').value === 'extend') sendView(); }, 700); });

  // ---------- input ----------
  // where the picture actually sits inside the stage (object-fit: contain leaves bars)
  function toMac(e) {
    const el = mode === 'relay' ? canvas : video;
    const iw = mode === 'relay' ? canvas.width : video.videoWidth, ih = mode === 'relay' ? canvas.height : video.videoHeight;
    const r = stage.getBoundingClientRect();
    if (!iw || !ih) return null;
    const scale = Math.min(r.width / iw, r.height / ih);
    const w = iw * scale, h = ih * scale, ox = r.left + (r.width - w) / 2, oy = r.top + (r.height - h) / 2;
    return { x: +((e.clientX - ox) / w).toFixed(5), y: +((e.clientY - oy) / h).toFixed(5) };
  }
  function mods(e) {
    let m = (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
    if ($('ctrlCmd').checked) { const c = m & 2, w = m & 8; m = (m & ~10) | (c ? 8 : 0) | (w ? 2 : 0); }
    return m;
  }
  function input(ev) { if (host.allow) send({ t: 'in', ev }); }

  let pendingMove = null, moveTimer = null;
  function flushMove() { moveTimer = null; if (pendingMove) { input(pendingMove); pendingMove = null; } }
  function queueMove(p, m) {
    pendingMove = { e: 'move', x: p.x, y: p.y, m };
    if (!moveTimer) moveTimer = setTimeout(flushMove, mode === 'relay' ? 50 : 12);
  }
  let wheelAcc = { dx: 0, dy: 0 }, wheelTimer = null;
  function queueWheel(dx, dy, m) {
    wheelAcc.dx += dx; wheelAcc.dy += dy;
    if (!wheelTimer) wheelTimer = setTimeout(() => {
      wheelTimer = null;
      const dxr = Math.round(wheelAcc.dx), dyr = Math.round(wheelAcc.dy);
      wheelAcc = { dx: 0, dy: 0 };
      if (dxr || dyr) input({ e: 'wheel', dx: dxr, dy: dyr, m });
    }, mode === 'relay' ? 60 : 16);
  }

  // ---- mouse, pen, trackpad ----
  stage.addEventListener('pointermove', e => {
    if (!welcomed) return;
    if (e.pointerType === 'touch') return touchMove(e);
    const p = toMac(e); if (!p) return;
    queueMove(p, mods(e));
  });
  stage.addEventListener('pointerdown', e => {
    if (!welcomed) return;
    stage.focus(); closeMenus();
    e.preventDefault();
    if (needTap) { startVideo(); return; } // this tap only starts the picture
    if (e.pointerType === 'touch') return touchDown(e);
    const p = toMac(e); if (!p) return;
    stage.setPointerCapture(e.pointerId);
    flushMove();
    input({ e: 'down', b: e.button, n: e.detail || 1, x: p.x, y: p.y, m: mods(e) });
  });
  stage.addEventListener('pointerup', e => {
    if (!welcomed) return;
    if (e.pointerType === 'touch') return touchUp(e, false);
    const p = toMac(e); if (!p) return;
    flushMove();
    input({ e: 'up', b: e.button, n: e.detail || 1, x: p.x, y: p.y, m: mods(e) });
  });
  stage.addEventListener('pointercancel', e => { if (welcomed && e.pointerType === 'touch') touchUp(e, true); });
  stage.addEventListener('contextmenu', e => e.preventDefault());
  stage.addEventListener('wheel', e => {
    e.preventDefault();
    if (!welcomed) return;
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    queueWheel(e.deltaX * k, e.deltaY * k, mods(e));
  }, { passive: false });

  // ---- touch screens (phone, iPad) ----
  // tap = click · double tap = double-click · drag one finger = scroll
  // press and hold, then drag = click-and-drag · two-finger tap = right-click · two-finger drag = scroll
  const T = { pts: new Map(), mode: null, start: null, startP: null, last: null, timer: null, moved: false, lastTap: 0, lastTapP: null };
  const TOUCH_SCROLL = 1.6, SLOP = 10;
  function centroid() { let x = 0, y = 0; for (const p of T.pts.values()) { x += p.x; y += p.y; } return { x: x / T.pts.size, y: y / T.pts.size }; }
  function touchDown(e) {
    try { stage.setPointerCapture(e.pointerId); } catch {}
    T.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!store.get('touchHint', false)) {
      store.set('touchHint', true);
      showNote('Tap = click · drag = scroll · hold, then drag = drag · two-finger tap = right-click');
      clearTimeout(flashT); flashT = setTimeout(hideNote, 5000);
    }
    if (T.pts.size === 1) {
      T.mode = 'pending'; T.start = { x: e.clientX, y: e.clientY }; T.startP = toMac(e); T.moved = false;
      clearTimeout(T.timer);
      T.timer = setTimeout(() => {
        if (T.mode !== 'pending' || !T.startP) return;
        T.mode = 'drag';                       // held still: start a click-and-drag
        input({ e: 'move', x: T.startP.x, y: T.startP.y, m: 0 });
        input({ e: 'down', b: 0, n: 1, x: T.startP.x, y: T.startP.y, m: 0 });
        flash('Dragging');
      }, 500);
    } else if (T.pts.size === 2) {
      clearTimeout(T.timer);
      if (T.mode === 'drag' && T.startP) input({ e: 'up', b: 0, n: 1, x: T.startP.x, y: T.startP.y, m: 0 });
      T.mode = 'two'; T.moved = false; T.last = centroid();
    }
  }
  function touchMove(e) {
    if (!T.pts.has(e.pointerId)) return;
    T.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (T.mode === 'pending' && Math.hypot(e.clientX - T.start.x, e.clientY - T.start.y) > SLOP) {
      clearTimeout(T.timer);
      T.mode = 'scroll'; T.last = { x: e.clientX, y: e.clientY };
      if (T.startP) input({ e: 'move', x: T.startP.x, y: T.startP.y, m: 0 }); // scroll whatever is under the finger
    }
    if (T.mode === 'scroll') {
      queueWheel(-(e.clientX - T.last.x) * TOUCH_SCROLL, -(e.clientY - T.last.y) * TOUCH_SCROLL, 0);
      T.last = { x: e.clientX, y: e.clientY };
    } else if (T.mode === 'drag') {
      const p = toMac(e); if (p) queueMove(p, 0);
    } else if (T.mode === 'two') {
      const c = centroid();
      if (!T.moved && Math.hypot(c.x - T.last.x, c.y - T.last.y) > SLOP) T.moved = true;
      if (T.moved) { queueWheel(-(c.x - T.last.x) * TOUCH_SCROLL, -(c.y - T.last.y) * TOUCH_SCROLL, 0); T.last = c; }
    }
  }
  function touchUp(e, cancelled) {
    if (!T.pts.has(e.pointerId)) return;
    T.pts.delete(e.pointerId);
    clearTimeout(T.timer);
    const p = T.startP;
    if (T.mode === 'pending' && !cancelled && p) {
      // a tap: click where the finger was (a quick second tap nearby makes a double-click)
      const dbl = Date.now() - T.lastTap < 400 && T.lastTapP && Math.hypot(p.x - T.lastTapP.x, p.y - T.lastTapP.y) < 0.02;
      const n = dbl ? 2 : 1;
      input({ e: 'move', x: p.x, y: p.y, m: 0 });
      input({ e: 'down', b: 0, n, x: p.x, y: p.y, m: 0 });
      input({ e: 'up', b: 0, n, x: p.x, y: p.y, m: 0 });
      T.lastTap = dbl ? 0 : Date.now(); T.lastTapP = p;
    } else if (T.mode === 'drag') {
      flushMove();
      const q = toMac(e) || p;
      if (q) input({ e: 'up', b: 0, n: 1, x: q.x, y: q.y, m: 0 });
    } else if (T.mode === 'two' && !T.moved && !cancelled && p) {
      // the first finger to lift ends a two-finger tap
      input({ e: 'move', x: p.x, y: p.y, m: 0 });
      input({ e: 'down', b: 2, n: 1, x: p.x, y: p.y, m: 0 });
      input({ e: 'up', b: 2, n: 1, x: p.x, y: p.y, m: 0 });
    }
    if (T.pts.size === 0) T.mode = null;
    else if (T.mode === 'two') T.mode = 'twoEnding'; // the other finger is ignored until it lifts
  }

  const held = new Set();
  function macKey(code) {
    let k = RD_KEYS[code];
    if (k == null) return null;
    if ($('ctrlCmd').checked) {
      if (code === 'ControlLeft') k = 55; else if (code === 'ControlRight') k = 54;
      else if (code === 'MetaLeft' || code === 'OSLeft') k = 59; else if (code === 'MetaRight' || code === 'OSRight') k = 62;
    }
    return k;
  }
  stage.addEventListener('keydown', e => {
    if (!welcomed) return;
    e.preventDefault();
    const k = macKey(e.code), m = mods(e);
    if (k != null) { held.add(k); input({ e: 'key', k, d: true, m }); }
    else if (e.key && e.key.length === 1) input({ e: 'text', s: e.key });
  });
  stage.addEventListener('keyup', e => {
    if (!welcomed) return;
    e.preventDefault();
    const k = macKey(e.code); if (k == null) return;
    held.delete(k);
    input({ e: 'key', k, d: false, m: mods(e) });
    // browsers on a Mac swallow key-ups while ⌘ is held; let go of everything when ⌘ comes up
    if (e.code.startsWith('Meta') || e.code.startsWith('OS')) {
      for (const h of held) input({ e: 'key', k: h, d: false, m: 0 });
      held.clear();
    }
  });
  function releaseAll() { if (welcomed) { held.clear(); input({ e: 'release' }); } }
  stage.addEventListener('blur', releaseAll);
  addEventListener('blur', releaseAll);

  // ---------- menus ----------
  function closeMenus() { document.querySelectorAll('.pop').forEach(p => p.hidden = true); }
  document.querySelectorAll('[data-menu]').forEach(b => b.onclick = e => {
    const pop = $(b.dataset.menu), was = pop.hidden;
    closeMenus(); pop.hidden = !was; e.stopPropagation();
  });
  document.addEventListener('click', e => { if (!e.target.closest('.pop')) closeMenus(); });
  document.querySelectorAll('[data-combo]').forEach(b => b.onclick = () => {
    input({ e: 'combo', keys: b.dataset.combo.split(',').map(n => RD_MAC[n]) });
    closeMenus(); stage.focus();
  });
  $('ctrlCmd').onchange = () => store.set('ctrlCmd', $('ctrlCmd').checked);
  $('clipSend').onclick = async () => {
    closeMenus();
    try { const text = await navigator.clipboard.readText(); send({ t: 'clipSet', text, paste: true }); flash('Pasted on the Mac'); }
    catch { $('typeBox').value = ''; $('typeDlg').showModal(); }
    stage.focus();
  };
  $('clipGet').onclick = () => { closeMenus(); send({ t: 'clipGet' }); };
  $('typeText').onclick = () => { closeMenus(); $('typeBox').value = ''; $('typeDlg').showModal(); };
  $('typeDlg').addEventListener('close', () => {
    if ($('typeDlg').returnValue === 'ok' && $('typeBox').value) send({ t: 'clipSet', text: $('typeBox').value, paste: true });
    stage.focus();
  });
  $('fs').onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else { await $('desk').requestFullscreen().catch(() => {}); try { await navigator.keyboard.lock(); } catch {} }
    stage.focus();
  };
  document.addEventListener('fullscreenchange', () => {
    $('desk').classList.toggle('fullscreen', !!document.fullscreenElement);
    $('fs').textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
  });
})();
