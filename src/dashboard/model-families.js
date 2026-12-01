// Shared by the Routing chart and both horizontal token bars.
(function () {
  "use strict";
  /** The hourly chart's model families in stacking order, baseline up. Opus, usually most of the tokens, sits on the
   * baseline, where its height reads straight off the axis; Fable, the family the split is about, sits on top, where its
   * own top edge is free; an unknown model ("Other models") sits just under Fable. The tooltip and legend list them top first. */
  const FAMILIES = [
    { key: "opus", name: "Opus" }, { key: "sonnet", name: "Sonnet" }, { key: "haiku", name: "Haiku" },
    { key: "other", name: "Other models" }, { key: "fable", name: "Fable" },
  ];
  /** "claude-opus-5-5" → "opus" by its model id prefix (older "claude-3-5-haiku-…" ids too); anything else → "other". */
  function modelFamily(model) {
    const m = /^claude-(?:\d[\d.-]*-)?(fable|opus|sonnet|haiku)(?:-|$)/i.exec(String(model ?? ""));
    return m ? m[1].toLowerCase() : "other";
  }
  // The historical two-segment response supplies only fable_tokens and the total.
  function tokenSegments(row) {
    const segments = FAMILIES.map(f => ({
      ...f, count: Number(f.key === "fable" ? row.family_fable_tokens ?? row.fable_tokens : row[f.key + "_tokens"]) || 0,
    }));
    const unknown = segments.find(f => f.key === "other");
    unknown.name = "Unknown models";
    if (row.other_tokens == null) {
      unknown.count = Number(row.tokens) - segments.reduce((sum, f) => sum + f.count, 0);
    }
    return segments.filter(f => f.count > 0);
  }

  function tokenDetails(segments, format) {
    return segments.map(f => `${format(f.count)} on ${f.name}`).join(", ");
  }

  function tokenBar(segments, max) {
    return segments.map(({ key, count }) => {
      const width = 100 * count / max;
      return width > 0.2 ? `<i class="${key}" data-w="${width.toFixed(2)}"></i>` : "";
    }).join("");
  }

  globalThis.ModelFamilies = { FAMILIES, modelFamily, tokenSegments, tokenDetails, tokenBar };
})();
