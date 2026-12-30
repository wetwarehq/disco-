(function (root) {
  'use strict';

  const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const LABEL_RE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/i;
  const STEWARD_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
  const vault = new Map();

  function validLabel(value) {
    return typeof value === 'string' && LABEL_RE.test(value);
  }

  function validSteward(value) {
    return typeof value === 'string' && STEWARD_RE.test(value);
  }

  function validTick(value) {
    return Number.isInteger(value) && value >= 1 && value <= 1000000000;
  }

  function hex(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function wipe(entry) {
    if (!entry) return;
    if (entry.ct) entry.ct.fill(0);
    if (entry.iv) entry.iv.fill(0);
    entry.key = null;
    entry.privateKey = null;
    entry.publicKey = null;
  }

  function drop(label) {
    wipe(vault.get(label));
    vault.delete(label);
  }

  function dropAll() {
    vault.forEach(wipe);
    vault.clear();
  }

  function vaultSize() {
    return vault.size;
  }

  async function sealIntoVault(label, secret, steward, tick) {
    if (!validLabel(label) || !validSteward(steward) || !validTick(tick)) {
      throw new Error('bad claim');
    }
    if (typeof secret !== 'string' || secret.length === 0 || secret.length > 4096) {
      throw new Error('bad input');
    }
    const bytes = new TextEncoder().encode(secret);
    try {
      const digest = hex(await crypto.subtle.digest('SHA-256', bytes));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      const ct = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: iv },
        key,
        bytes
      ));
      const pair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign', 'verify']
      );
      const payload = new TextEncoder().encode(label + '\n' + digest + '\n' + steward + '\n' + String(tick));
      const sig = new Uint8Array(await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        payload
      ));
      const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
      const signer = hex(await crypto.subtle.digest('SHA-256', spki));
      drop(label);
      vault.set(label, {
        key: key,
        iv: iv,
        ct: ct,
        privateKey: pair.privateKey,
        publicKey: pair.publicKey
      });
      return {
        digest: digest,
        sig: hex(sig),
        signer: signer,
        holding: vault.size
      };
    } finally {
      bytes.fill(0);
    }
  }

  async function selfTest() {
    const bytes = new TextEncoder().encode('abc');
    try {
      const digest = hex(await crypto.subtle.digest('SHA-256', bytes));
      if (digest !== ABC_SHA256) return false;
      const pair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign', 'verify']
      );
      const payload = new TextEncoder().encode('selftest\n' + digest);
      const sig = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        payload
      );
      return crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.publicKey,
        sig,
        payload
      );
    } finally {
      bytes.fill(0);
    }
  }

  root.PortalSeal = {
    validLabel: validLabel,
    validSteward: validSteward,
    validTick: validTick,
    sealIntoVault: sealIntoVault,
    drop: drop,
    dropAll: dropAll,
    vaultSize: vaultSize,
    selfTest: selfTest,
    ABC_SHA256: ABC_SHA256
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
