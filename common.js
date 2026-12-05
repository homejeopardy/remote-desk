// Shared by the viewer website and the Mac's control page.
// Everything that crosses the public relay is encrypted with AES-GCM using a key made from the
// room code + passcode, so the relay (and anyone listening on it) sees only noise.
(function () {
  const RELAYS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];
  const ICE = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
  const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
  const CHUNK = 60000;
  const te = new TextEncoder(), td = new TextDecoder();

  function randCode(n) {
    const out = [], buf = new Uint32Array(n);
    crypto.getRandomValues(buf);
    for (let i = 0; i < n; i++) out.push(ALPHA[buf[i] % ALPHA.length]);
    return out.join('');
  }
  const rid = () => randCode(10);
  const normRoom = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const normPass = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  const formatPass = s => normPass(s).replace(/(.{4})(?=.)/g, '$1-');
  const topic = (room, sub) => `remote-desk/v1/${room}/${sub}`;

  async function deriveKey(room, pass) {
    const base = await crypto.subtle.importKey('raw', te.encode(normPass(pass)), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: te.encode('remote-desk/v1/' + normRoom(room)), iterations: 250000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  // envelope: iv(12) | AES-GCM( kind(1) | body )
  async function seal(key, kind, body) {
    const plain = new Uint8Array(1 + body.length);
    plain[0] = kind; plain.set(body, 1);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv); out.set(ct, 12);
    return out;
  }
  async function unseal(key, buf) {
    try {
      const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      if (u.length < 30) return null;
      const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, key, u.subarray(12)));
      return { kind: plain[0], body: plain.subarray(1) };
    } catch { return null; }
  }

  // ---- relay connection (MQTT over secure websockets, public brokers) ----
  // host: connected to every relay, listens on .../host
  // viewer: one relay at a time (falls back to the next), listens on .../view/<cid>
  class Relay {
    constructor(o) {
      Object.assign(this, { onMessage() {}, onChunk() {}, onState() {}, onStatus() {} }, o);
      this.clients = []; this.seen = new Map(); this.idx = 0;
      if (!window.mqtt) { this.onStatus('nolib'); return; }
      if (this.role === 'host') RELAYS.forEach((u, i) => this.open(i));
      else this.open(0);
    }
    open(i) {
      const role = this.role, room = this.room;
      const opts = { clientId: `rd-${role[0]}-${rid()}`, clean: true, reconnectPeriod: 3000, connectTimeout: 9000, keepalive: 20 };
      if (role === 'host') opts.will = { topic: topic(room, 'state'), payload: 'offline', qos: 1, retain: true };
      const c = mqtt.connect(RELAYS[i], opts);
      c.rdIndex = i;
      this.clients[i] = c;
      c.on('connect', async () => {
        if (role === 'host') {
          c.subscribe(topic(room, 'host'), { qos: 0 });
          c.publish(topic(room, 'state'), await seal(this.key, 1, te.encode(JSON.stringify({ t: 'online', ts: Date.now() }))), { qos: 1, retain: true });
        } else {
          c.subscribe([topic(room, 'view/' + this.cid), topic(room, 'state')], { qos: 0 });
        }
        this.onStatus('connected', i);
      });
      if (role === 'host') {
        // re-announce now and then, in case an old window's "offline" will landed after ours
        clearInterval(c.rdAnnounce);
        c.rdAnnounce = setInterval(async () => {
          if (c.connected) c.publish(topic(room, 'state'), await seal(this.key, 1, te.encode(JSON.stringify({ t: 'online', ts: Date.now() }))), { qos: 1, retain: true });
        }, 30000);
      }
      c.on('message', (t, payload) => this.receive(t, payload, i));
      c.on('close', () => this.onStatus('closed', i));
      c.on('error', e => console.warn('relay', RELAYS[i], e && e.message));
      if (role !== 'host') {
        // viewer: if this relay doesn't come up, try the next one
        clearTimeout(this.fallback);
        this.fallback = setTimeout(() => {
          if (!c.connected && RELAYS.length > 1) { c.end(true); this.idx = (i + 1) % RELAYS.length; this.open(this.idx); }
        }, 9000);
      }
    }
    get connected() { return this.clients.some(c => c && c.connected); }
    async receive(t, payload, i) {
      if (t === topic(this.room, 'state')) {
        if (!payload.length) return this.onState(null);
        if (td.decode(payload) === 'offline') return this.onState('offline');
        const m = await unseal(this.key, payload);
        return this.onState(m ? 'online' : 'badkey');
      }
      const m = await unseal(this.key, payload);
      if (!m) return; // not ours, or wrong passcode
      if (m.kind === 1) {
        let o; try { o = JSON.parse(td.decode(m.body)); } catch { return; }
        if (!o || typeof o.mid !== 'string' || Math.abs(Date.now() - (o.ts || 0)) > 10 * 60 * 1000) return;
        if (this.seen.has(o.mid)) return;
        this.seen.set(o.mid, Date.now());
        if (this.seen.size > 2000) for (const [k] of this.seen) { this.seen.delete(k); if (this.seen.size < 1500) break; }
        this.onMessage(o, i);
      } else if (m.kind === 2) {
        const dv = new DataView(m.body.buffer, m.body.byteOffset, m.body.byteLength);
        this.onChunk(dv.getUint32(0), dv.getUint16(4), dv.getUint16(6), m.body.subarray(8), i);
      }
    }
    client(i) {
      if (i != null && this.clients[i] && this.clients[i].connected) return this.clients[i];
      return this.clients.find(c => c && c.connected);
    }
    async send(sub, obj, i) {
      const c = this.client(i); if (!c) return false;
      obj.mid = rid(); obj.ts = Date.now();
      c.publish(topic(this.room, sub), await seal(this.key, 1, te.encode(JSON.stringify(obj))), { qos: 0 });
      return true;
    }
    // a JPEG split into encrypted pieces small enough for public brokers
    async sendFrame(sub, fid, bytes, i) {
      const c = this.client(i); if (!c) return false;
      const count = Math.max(1, Math.ceil(bytes.length / CHUNK));
      for (let k = 0; k < count; k++) {
        const part = bytes.subarray(k * CHUNK, (k + 1) * CHUNK);
        const body = new Uint8Array(8 + part.length);
        const dv = new DataView(body.buffer);
        dv.setUint32(0, fid); dv.setUint16(4, k); dv.setUint16(6, count);
        body.set(part, 8);
        c.publish(topic(this.room, sub), await seal(this.key, 2, body), { qos: 0 });
      }
      return true;
    }
    async goodbye() {
      for (const c of this.clients) if (c && c.connected && this.role === 'host') c.publish(topic(this.room, 'state'), 'offline', { qos: 1, retain: true });
    }
    end() { clearTimeout(this.fallback); for (const c of this.clients) if (c) { clearInterval(c.rdAnnounce); c.end(true); } this.clients = []; }
  }

  // puts frame chunks back together (viewer side)
  class Assembler {
    constructor(onFrame) { this.onFrame = onFrame; this.parts = new Map(); }
    add(fid, idx, count, data) {
      let p = this.parts.get(fid);
      if (!p) { p = { got: 0, arr: new Array(count), at: Date.now() }; this.parts.set(fid, p); }
      if (p.arr[idx]) return;
      p.arr[idx] = data.slice(); p.got++;
      if (p.got === count) {
        this.parts.delete(fid);
        const total = p.arr.reduce((n, a) => n + a.length, 0), out = new Uint8Array(total);
        let o = 0; for (const a of p.arr) { out.set(a, o); o += a.length; }
        this.onFrame(fid, out);
      }
      for (const [k, v] of this.parts) if (Date.now() - v.at > 5000) this.parts.delete(k);
    }
  }

  window.RD = { RELAYS, ICE, randCode, rid, normRoom, normPass, formatPass, deriveKey, Relay, Assembler, te, td };
})();
