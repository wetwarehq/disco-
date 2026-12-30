importScripts('./seal.js');

function replyOk(id, gen, out) {
  self.postMessage({
    op: 'sealed',
    id: id,
    gen: gen,
    ok: true,
    digest: out.digest,
    sig: out.sig,
    signer: out.signer,
    holding: out.holding
  });
}

function replyFail(id, gen) {
  self.postMessage({ op: 'sealed', id: id, gen: gen, ok: false });
}

function sealAndReply(id, gen, label, steward, tick, secret) {
  const pending = PortalSeal.sealIntoVault(label, secret, steward, tick);
  pending.then(
    function (out) { replyOk(id, gen, out); },
    function () { replyFail(id, gen); }
  );
}

self.onmessage = function (event) {
  const msg = event.data || {};
  if (msg.op === 'selftest') {
    PortalSeal.selfTest().then(
      function (ok) { self.postMessage({ op: 'selftest', ok: ok === true }); },
      function () { self.postMessage({ op: 'selftest', ok: false }); }
    );
    return;
  }
  if (msg.op === 'dropAll') {
    PortalSeal.dropAll();
    self.postMessage({ op: 'dropped', holding: 0 });
    return;
  }
  if (msg.op === 'drop') {
    PortalSeal.drop(msg.label);
    self.postMessage({ op: 'dropped', holding: PortalSeal.vaultSize() });
    return;
  }
  if (msg.op === 'seal') {
    const secret = typeof msg.secret === 'string' ? msg.secret : '';
    msg.secret = '';
    sealAndReply(msg.id, msg.gen, msg.label, msg.steward, msg.tick, secret);
  }
};
