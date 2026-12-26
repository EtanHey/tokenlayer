// Shared by the Routing chart and both horizontal token bars.
(function () {
  "use strict";
  /** The hourly chart's model families in stacking order, baseline up. Opus, usually most of the tokens, sits on the
   * baseline, where its height reads straight off the axis; Fable, the family the split is about, sits on top, where its
   * own top edge is free; an unknown model ("Unknown models") sits just under Fable. The tooltip and legend list them top first. */
  const FAMILIES = [
    { key: "opus", name: "Opus" }, { key: "sonnet", name: "Sonnet" }, { key: "haiku", name: "Haiku" },
    { key: "other", name: "Unknown models" }, { key: "fable", name: "Fable" },
  ];
  /** "claude-opus-5-5" → "opus" by its model id prefix (older "claude-3-5-haiku-…" ids too); anything else → "other". */
  function modelFamily(model) {
    const m = /^claude-(?:\d[\d.-]*-)?(fable|opus|sonnet|haiku)(?:-|$)/i.exec(String(model ?? ""));
    return m ? m[1].toLowerCase() : "other";
  }
  /** Names for a list of models, out of `all` the models in play: a family's name when the list holds the whole family, and
   * each model by its version ("Opus 5.5") when the family is divided, so a name never covers a model that is elsewhere.
   * Families come in `order` (chart keys). An unknown model keeps its id. */
  function namedModels(models, all = models, order = ["opus", "sonnet", "haiku", "other", "fable"]) {
    const version = (m) => {
      const [, before, after] = /^claude-(?:(\d{1,2}(?:-\d{1,2})?)-)?[a-z]+(?:-(\d{1,2}(?:-\d{1,2})?)(?=-|$))?/i.exec(m) ?? [];
      return (before ?? after)?.replace("-", ".");
    };
    const out = new Map(), list = [...new Set(models.map((m) => String(m ?? "")))];
    for (const m of list) {
      const key = modelFamily(m), family = key === "other" ? m : FAMILIES.find((f) => f.key === key).name;
      const kin = all.filter((x) => modelFamily(x) === key);
      const whole = key === "other" || kin.every((x) => list.includes(x));
      const twin = kin.some((x) => x !== m && version(x) === version(m));
      const name = whole ? family : version(m) && !twin ? family + " " + version(m) : m;
      out.set(key + ":" + name, { key, name });
    }
    return [...out.values()].sort((x, y) => order.indexOf(x.key) - order.indexOf(y.key));
  }
  // The historical two-segment response supplies only fable_tokens and the total.
  function tokenSegments(row) {
    const segments = FAMILIES.map(f => ({
      ...f, count: Number(f.key === "fable" ? row.family_fable_tokens ?? row.fable_tokens : row[f.key + "_tokens"]) || 0,
    }));
    const unknown = segments.find(f => f.key === "other");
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

  globalThis.ModelFamilies = { FAMILIES, modelFamily, namedModels, tokenSegments, tokenDetails, tokenBar };
})();
