import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mature, parseExport, planSeries, scoreSeries, type Predictions, type Request } from "./evaluate";

const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const read = (path: string) => readFileSync(path, "utf8");
const write = (path: string, data: unknown) =>
  writeFileSync(path, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600 });

function indexPredictions(raw: string, batch: string, requests: Request[]): Predictions {
  const envelope = JSON.parse(raw);
  if (envelope.requestSha256 !== digest(batch) || !Array.isArray(envelope.items) ||
      envelope.items.length !== requests.length) throw Error("Prediction batch mismatch");
  const expected = new Map(requests.map(r => [r.id, r.steps]));
  const predictions: Predictions = new Map();
  for (const { id, levels } of envelope.items) {
    if (!expected.has(id) || predictions.has(id) || !Array.isArray(levels) || levels.length !== expected.get(id) ||
        levels.some(v => v !== null && !Number.isFinite(v))) throw Error("Invalid prediction");
    predictions.set(id, levels);
  }
  return predictions;
}

function run(args: string[]) {
  const [action, mode, input, output, predictionsPath] = args;
  if ((action !== "prepare" && action !== "score") ||
      (mode !== "qualified" && mode !== "sensitivity" && mode !== "synthetic") ||
      !input || !output || args.length > 5 || (action === "prepare" && predictionsPath))
    throw Error("Usage: bun run.ts prepare|score qualified|sensitivity|synthetic INPUT OUTPUT [PREDICTIONS]");
  const raw = read(input);
  const exp = parseExport(JSON.parse(raw));
  let nextId = 0;
  const plans = exp.series.map(series => {
    const plan = planSeries(series, nextId);
    nextId = plan.nextId;
    return plan;
  });
  const requests = plans.flatMap((plan, i) => [...new Map(plan.tickets.flatMap(t =>
    t.request && mature(t, exp.series[i]!) ? [[t.request.id, t.request] as const] : [])).values()]);
  const batch = JSON.stringify({ items: requests }) + "\n";
  if (action === "prepare") {
    write(output, { items: requests });
    console.log(JSON.stringify({ requests: requests.length, mode }));
    return;
  }
  const predictions = predictionsPath ? indexPredictions(read(predictionsPath), batch, requests) : new Map();
  const result = exp.series.map((s, i) => ({ provider: s.provider, meter: s.meter,
    segment: s.segment, observations: s.rows.length, evaluatedDays: (s.end - s.start) / 86_400_000,
    scores: scoreSeries(s, plans[i]!, predictions).map(cell => ({ ...cell,
      screens: mode === "qualified" ? cell.screens : cell.screens.map(screen => ({
        ...screen, result: mode === "synthetic" ? "SYNTHETIC_ONLY" : "SENSITIVITY_ONLY",
      })),
    })),
  }));
  write(output, { mode, inputSha256: digest(raw), requests: requests.length, predictions: predictions.size, series: result });
  console.log(JSON.stringify({ series: result.length, requests: requests.length, predictions: predictions.size, mode }));
}

if (import.meta.main) {
  try {
    run(Bun.argv.slice(2));
  } catch {
    // Parse errors can contain fragments of the input. Emit a fixed diagnostic.
    console.error("Forecast backtest failed. Check arguments, numeric export, output path and prediction batch.");
    process.exitCode = 1;
  }
}
