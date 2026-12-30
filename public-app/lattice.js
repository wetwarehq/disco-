(function (root) {
  'use strict';

  function empty() {
    return { cells: Object.create(null) };
  }

  function copyClock(clock) {
    const out = Object.create(null);
    if (!clock) return out;
    Object.keys(clock).forEach(function (key) {
      out[key] = clock[key];
    });
    return out;
  }

  function joinClock(left, right) {
    const out = Object.create(null);
    const keys = Object.create(null);
    Object.keys(left || {}).forEach(function (key) { keys[key] = true; });
    Object.keys(right || {}).forEach(function (key) { keys[key] = true; });
    Object.keys(keys).forEach(function (key) {
      const a = left && left[key] ? left[key] : 0;
      const b = right && right[key] ? right[key] : 0;
      out[key] = a > b ? a : b;
    });
    return out;
  }

  function admit(state, input) {
    const key = input.key;
    const digest = input.digest;
    const steward = input.steward;
    if (typeof key !== 'string' || typeof digest !== 'string' || typeof steward !== 'string') {
      throw new Error('bad claim');
    }
    const prev = state.cells[key];
    const tick = ((prev && prev.clock && prev.clock[steward]) || 0) + 1;
    const clock = joinClock(prev && prev.clock, { [steward]: tick });
    let status = 'val';
    let kept = digest;
    let event = prev ? 'joined' : 'inserted';
    if (prev && (prev.status === 'top' || prev.digest !== digest)) {
      status = 'top';
      kept = null;
      event = 'frozen';
    }
    const cells = Object.create(null);
    Object.keys(state.cells).forEach(function (name) {
      cells[name] = state.cells[name];
    });
    cells[key] = { status: status, digest: kept, clock: clock };
    return { state: { cells: cells }, event: event, tick: tick };
  }

  function list(state) {
    return Object.keys(state.cells).sort().map(function (key) {
      const cell = state.cells[key];
      return {
        key: key,
        status: cell.status,
        digest: cell.digest,
        clock: copyClock(cell.clock)
      };
    });
  }

  const api = {
    empty: empty,
    joinClock: joinClock,
    admit: admit,
    list: list
  };
  root.PortalLattice = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
