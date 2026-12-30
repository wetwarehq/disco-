(function () {
  'use strict';

  const latticeApi = globalThis.PortalLattice;
  const sealApi = globalThis.PortalSeal;
  const els = {
    label: document.getElementById('label'),
    steward: document.getElementById('steward'),
    secret: document.getElementById('secret'),
    seal: document.getElementById('seal'),
    forget: document.getElementById('forget'),
    toggle: document.getElementById('toggle'),
    status: document.getElementById('status'),
    list: document.getElementById('list'),
    count: document.getElementById('count'),
    vault: document.getElementById('vault'),
    crypto: document.getElementById('crypto')
  };

  let lattice = latticeApi.empty();
  let sigs = Object.create(null);
  let worker = null;
  let generation = 0;
  let inflight = false;
  let forgetArmed = false;
  let holding = 0;
  let mode = 'starting';
  let booted = false;
  const pending = new Map();
  const timers = new Map();

  function setStatus(text) {
    els.status.textContent = text;
  }

  function stewardValue() {
    const value = els.steward.value.trim();
    return value || 'steward';
  }

  function clockText(clock) {
    return Object.keys(clock).sort().map(function (key) {
      return key + ':' + clock[key];
    }).join(' · ');
  }

  function shortHex(value) {
    if (!value || value.length < 24) return value || '';
    return value.slice(0, 12) + '…' + value.slice(-8);
  }

  function render() {
    const rows = latticeApi.list(lattice);
    const frozen = rows.filter(function (row) { return row.status === 'top'; }).length;
    els.count.textContent = String(rows.length);
    els.vault.textContent = holding === 0
      ? 'Worker vault empty. Nothing is uploaded.'
      : 'Session vault is holding ' + holding + (holding === 1 ? ' sealed blob' : ' sealed blobs') + ' in this frame. Nothing is uploaded.';
    els.list.replaceChildren();
    if (rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = 'No claims yet. A seal writes a digest handle, not the input.';
      els.list.appendChild(empty);
      return;
    }
    rows.forEach(function (row) {
      const card = document.createElement('article');
      card.className = 'claim ' + row.status;
      const head = document.createElement('div');
      head.className = 'claim-head';
      const title = document.createElement('h3');
      title.textContent = row.key;
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = row.status === 'top' ? 'TOP' : 'VAL';
      head.append(title, badge);
      const digest = document.createElement('p');
      digest.className = 'digest';
      digest.textContent = row.status === 'top'
        ? 'Conflict frozen. No value kept.'
        : 'sha256:' + row.digest;
      const clock = document.createElement('p');
      clock.className = 'clock';
      clock.textContent = clockText(row.clock);
      card.append(head, digest, clock);
      if (row.status === 'val' && sigs[row.key]) {
        const sig = document.createElement('p');
        sig.className = 'sig';
        sig.textContent = 'Signed claim. Signer ' + shortHex(sigs[row.key].signer) + '.';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ghost copy';
        button.textContent = 'Copy handle';
        button.addEventListener('click', function () {
          copyText('sha256:' + row.digest);
        });
        card.append(sig, button);
      }
      els.list.appendChild(card);
    });
    if (frozen) {
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = frozen === 1
        ? '1 key is TOP. Conflicting digests are not merged.'
        : frozen + ' keys are TOP. Conflicting digests are not merged.';
      els.list.appendChild(note);
    }
  }

  function copyText(text) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      setStatus('Clipboard is blocked here. The handle is on screen.');
      return;
    }
    navigator.clipboard.writeText(text).then(
      function () { setStatus('Copied the digest handle.'); },
      function () { setStatus('Clipboard is blocked here. The handle is on screen.'); }
    );
  }

  function setBusy(busy) {
    inflight = busy;
    els.seal.disabled = busy || mode === 'down' || mode === 'starting';
  }

  function currentTick(label, steward) {
    const prev = lattice.cells[label];
    return ((prev && prev.clock && prev.clock[steward]) || 0) + 1;
  }

  function drop(label) {
    if (mode === 'worker' && worker) {
      worker.postMessage({ op: 'drop', label: label });
      return;
    }
    sealApi.drop(label);
    holding = sealApi.vaultSize();
    render();
  }

  function clearTimer(id) {
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
  }

  function onSealed(msg) {
    const job = pending.get(msg.id);
    if (!job || job.gen !== generation) return;
    pending.delete(msg.id);
    clearTimer(msg.id);
    setBusy(false);
    if (!msg.ok || !/^[0-9a-f]{64}$/.test(msg.digest || '')) {
      drop(job.label);
      setStatus('Seal failed. The field was cleared and nothing was sent.');
      render();
      return;
    }
    const admitted = latticeApi.admit(lattice, {
      key: job.label,
      digest: msg.digest,
      steward: job.steward
    });
    if (admitted.tick !== job.tick) {
      drop(job.label);
      setStatus('Clock mismatch. The sealed value was dropped.');
      render();
      return;
    }
    lattice = admitted.state;
    if (admitted.event === 'frozen') {
      delete sigs[job.label];
      drop(job.label);
      setStatus('TOP. This key already had a different digest, so the value was dropped.');
    } else {
      if (msg.sig && msg.signer) sigs[job.label] = { sig: msg.sig, signer: msg.signer };
      if (typeof msg.holding === 'number') holding = msg.holding;
      setStatus(admitted.event === 'joined'
        ? 'Joined. Same digest, clocks merged. The field was cleared.'
        : 'Sealed. Only the digest handle is shown. The field was cleared.');
    }
    render();
  }

  function armTimer(id) {
    timers.set(id, setTimeout(function () {
      if (!pending.has(id)) return;
      pending.delete(id);
      setBusy(false);
      setStatus('Seal timed out. The field was cleared and nothing was sent.');
    }, 8000));
  }

  function onSeal() {
    if (inflight || mode === 'down' || mode === 'starting') return;
    const label = els.label.value.trim();
    const steward = stewardValue();
    const secret = els.secret.value;
    if (!sealApi.validLabel(label)) {
      setStatus('Key must look like auth/provider.');
      return;
    }
    if (!sealApi.validSteward(steward)) {
      setStatus('Steward must be a short name.');
      return;
    }
    if (secret.length === 0) {
      setStatus('The field is empty.');
      return;
    }
    if (secret.length > 4096) {
      els.secret.value = '';
      setStatus('Too long. The field was cleared and nothing was sent.');
      return;
    }
    const tick = currentTick(label, steward);
    const id = String(generation) + ':' + String(Date.now());
    els.secret.value = '';
    els.secret.type = 'password';
    els.toggle.textContent = 'Show';
    els.toggle.setAttribute('aria-pressed', 'false');
    pending.set(id, { label: label, steward: steward, tick: tick, gen: generation });
    setBusy(true);
    setStatus(mode === 'worker' ? 'Sealing in the worker.' : 'Sealing on this page. Nothing is sent.');
    armTimer(id);
    if (mode === 'worker' && worker) {
      worker.postMessage({
        op: 'seal',
        id: id,
        gen: generation,
        secret: secret,
        label: label,
        steward: steward,
        tick: tick
      });
      return;
    }
    sealApi.sealIntoVault(label, secret, steward, tick).then(
      function (out) {
        onSealed({
          id: id,
          gen: generation,
          ok: true,
          digest: out.digest,
          sig: out.sig,
          signer: out.signer,
          holding: out.holding
        });
      },
      function () {
        onSealed({ id: id, gen: generation, ok: false });
      }
    );
  }

  function forget() {
    if (!forgetArmed) {
      forgetArmed = true;
      els.forget.textContent = 'Confirm forget';
      setTimeout(function () {
        if (!forgetArmed) return;
        forgetArmed = false;
        els.forget.textContent = 'Forget session';
      }, 4000);
      return;
    }
    forgetArmed = false;
    els.forget.textContent = 'Forget session';
    generation += 1;
    pending.clear();
    timers.forEach(function (timer) {
      clearTimeout(timer);
    });
    timers.clear();
    lattice = latticeApi.empty();
    sigs = Object.create(null);
    holding = 0;
    els.secret.value = '';
    els.secret.type = 'password';
    els.toggle.textContent = 'Show';
    setBusy(false);
    if (mode === 'worker' && worker) worker.postMessage({ op: 'dropAll' });
    else sealApi.dropAll();
    setStatus('Session forgotten. The vault in this frame was cleared.');
    render();
  }

  function failClosed(reason) {
    mode = 'down';
    booted = true;
    els.seal.disabled = true;
    els.crypto.textContent = reason;
    setStatus(reason);
  }

  function startLocal() {
    if (booted) return;
    booted = true;
    if (worker) {
      worker.terminate();
      worker = null;
    }
    sealApi.selfTest().then(
      function (ok) {
        if (!ok) {
          failClosed('WebCrypto check failed. Sealing is disabled.');
          return;
        }
        mode = 'local';
        els.crypto.textContent = 'WebCrypto ready on this page. The worker did not start. Still no network.';
        els.seal.disabled = false;
        setStatus('Ready. The input stays in this frame.');
      },
      function () {
        failClosed('WebCrypto is unavailable. Open this activity over https.');
      }
    );
  }

  function onWorkerMessage(event) {
    const msg = event.data || {};
    if (msg.op === 'selftest') {
      if (booted) return;
      if (msg.ok === true) {
        booted = true;
        mode = 'worker';
        els.crypto.textContent = 'WebCrypto ready in the worker. SHA-256 and P-256 checked.';
        els.seal.disabled = false;
        setStatus('Ready. The input stays in this frame.');
        return;
      }
      startLocal();
      return;
    }
    if (msg.op === 'sealed') onSealed(msg);
    if (msg.op === 'dropped' && typeof msg.holding === 'number') {
      holding = msg.holding;
      render();
    }
  }

  function boot() {
    render();
    if (!globalThis.crypto || !crypto.subtle) {
      failClosed('WebCrypto is unavailable. Open this activity over https.');
      return;
    }
    try {
      worker = new Worker('./seal-worker.js');
    } catch (error) {
      startLocal();
      return;
    }
    worker.onmessage = onWorkerMessage;
    worker.onerror = function () {
      if (mode === 'worker') {
        failClosed('Worker stopped. Forget the session and reload before sealing again.');
        return;
      }
      startLocal();
    };
    worker.postMessage({ op: 'selftest' });
    setTimeout(function () {
      if (!booted) startLocal();
    }, 5000);
  }

  els.seal.addEventListener('click', onSeal);
  els.forget.addEventListener('click', forget);
  els.toggle.addEventListener('click', function () {
    const shown = els.secret.type === 'text';
    els.secret.type = shown ? 'password' : 'text';
    els.toggle.textContent = shown ? 'Show' : 'Hide';
    els.toggle.setAttribute('aria-pressed', shown ? 'false' : 'true');
  });
  els.secret.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      onSeal();
    }
  });
  addEventListener('pagehide', function () {
    if (mode === 'worker' && worker) worker.postMessage({ op: 'dropAll' });
    else sealApi.dropAll();
  });

  boot();
})();
