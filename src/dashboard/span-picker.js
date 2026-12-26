// A picker owns the requested key and the last displayed response independently.
// `segment(key)`, when given, is the picker button for a key: while a picked span loads, that one segment carries
// data-loading (its ring shows after 200 ms, in CSS), and only that one.
// `reuse(key, shown)`, when given, may draw `key` from the answer already shown (two keys that read the same thing) and
// return true; that key is then shown with no read.
globalThis.spanPicker = function spanPicker({ initial, label, sync, focus, read, show, feedback, targets, refreshButton, segment, reuse }) {
  const status = feedback.querySelector("[role=status]");
  const back = feedback.querySelector("button");
  let selected = initial, shown = null, active = null, failed = false, spinning = null;

  function paint(message, pending, offerBack = false) {
    const showingPrevious = shown !== null && shown !== selected;
    status.textContent = message;
    const hideBack = !offerBack || !showingPrevious;
    if (hideBack && document.activeElement === back) focus(selected);
    back.hidden = hideBack;
    if (!back.hidden) back.textContent = "Back to " + label(shown);
    for (const target of targets) {
      if (pending && selected !== shown) target.setAttribute("aria-busy", "true");
      else target.removeAttribute("aria-busy");
      target.classList.toggle("span-previous", showingPrevious);
    }
    const spin = pending && selected !== shown && shown !== null && segment ? segment(selected) : null;
    if (spinning !== spin) {
      spinning?.removeAttribute("data-loading");
      spin?.setAttribute("data-loading", "");
      spinning = spin;
    }
  }

  function finish() {
    const request = active;
    active = null;
    if (!request) return;
    clearTimeout(request.slow);
    clearTimeout(request.deadline);
    refreshButton?.removeAttribute("aria-busy");
  }

  // While an older answer for the same key is still shown, only its refresh failed.
  const failure = (key) => (key === shown ? "Could not refresh." : "Could not load " + label(key) + ".");

  async function load(force, picking = false) {
    const key = selected, controller = new AbortController();
    const request = { controller };
    active = request;
    failed = false;
    refreshButton?.setAttribute("aria-busy", "true");
    paint(picking || shown === null ? "Loading " + label(key) + "…" : "", true);
    request.slow = setTimeout(() => paint(label(key) + " is taking longer to load.", true, true), 2000);
    function fail(message) {
      finish();
      failed = true;
      paint(message, false, true);
    }
    request.deadline = setTimeout(() => {
      fail("Loading " + label(key) + " timed out.");
      controller.abort();
    }, 20_000);
    try {
      const response = await read(key, force, controller.signal);
      if (active !== request) return;
      if (!show(response, key, shown)) {
        fail(failure(key));
        return;
      }
      shown = key;
      finish();
      paint("", false);
    } catch {
      if (active === request) fail(failure(key));
    }
  }

  function select(key) {
    if (key === selected && !failed) return;
    const retry = key === selected && failed;
    const obsolete = active;
    finish();
    obsolete?.controller.abort();
    selected = key;
    failed = false;
    sync(key);
    if (key === shown && !retry) paint("", false);
    else if (!retry && shown !== null && reuse?.(key, shown)) {
      shown = key;
      paint("", false);
    } else void load(false, true);
  }

  back.addEventListener("click", () => {
    select(shown);
    focus(selected);
  });
  sync(initial);
  return {
    select,
    refresh(force = false) {
      if (!active && (!failed || force || shown === null || shown === selected)) return load(force);
    },
  };
};
