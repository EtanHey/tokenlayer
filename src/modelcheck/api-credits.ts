// One line in the inbox before a free API credit is lost, or one of its keys ends. Each is said once, ever.
import { M4_FILE, deliveredBlock } from "../dashboard/credits-source";
import { API_SPEND, OLD_MS, keyOf, live, readSpendKept, split, together } from "../usage/api-credits";
import { timedOut, within } from "../lib/within";

const WEEK = 7 * 86_400_000;
const zone = { timeZone: "Asia/Jerusalem" } as const;
const part = (t: number, o: Intl.DateTimeFormatOptions) => new Date(t).toLocaleString("en-GB", { ...zone, ...o });
/** "Sun 3 Jan, 02:00", in Israel. */
const when = (t: number) => `${part(t, { weekday: "short" })} ${part(t, { day: "numeric" })} ${part(t, { month: "long" }).slice(0, 3)}, ${part(t, { hour: "2-digit", minute: "2-digit" })}`;
const money = (usd: number) => usd > 0 && usd < 1 ? "less than $1" : "$" + Math.round(usd).toLocaleString("en-US");

type Options = { now: Date; state: string; log: (message: string) => void; path?: string; dir?: string; limitMs?: number;
  /** Posts a line unless its id was posted before. */ post: (id: string, title: string) => void };

/** Looks at the count the M4 sent and at this Mac's own requests. Never throws: what fails is logged and tried again by the next run.
 * True when a read never came back: it would keep the process alive, so the caller has to end it. */
export async function creditAlarms(o: Options): Promise<boolean> {
  const say = (message: string) => o.log("api credits: " + message), now = o.now.getTime();
  try {
    // Only the reads can wait, and nothing is posted before they are done: a read given up on posts nothing later.
    const { block, own } = await within((async () => {
      const block = await deliveredBlock(o.path ?? M4_FILE);
      return { block, own: block ? await readSpendKept(o.state + "/api-spend-cache.json", o.dir ?? API_SPEND, block.credits, now) : { first: null, spent: [] } };
    })(), o.limitMs);
    if (!block) { say("none typed in"); return false; }
    const counted = Date.parse(block.observed_at);
    // This Mac's clock was put back: what it thinks is due may be long past.
    if (counted > now + 60_000) { say("the count is from later than this clock: nothing checked"); return false; }
    const running = split(block.credits, together(block, own)).filter(c => live(c, now));
    const note = now - counted > OLD_MS ? ` The M4's count is from ${when(counted)}.` : "";
    for (const c of running) {
      const who = c.service + (c.account ? ` (${c.account})` : ""), ends = Date.parse(c.expires), spent = Math.round((c.usd - c.left) * 100), left = (c.loose ? "at least " : "") + money(c.left);
      if (ends - now <= WEEK && spent * 2 < Math.round(c.usd * 100))
        o.post("waste " + c.id, `${who} has ${left} of ${money(c.usd)} left, and it is lost on ${when(ends)}.${note}`);
      // "Nothing" needs seven days on both clocks, and a count that saw all of them and is not old: the M4 may have spent something since.
      if (Math.min(counted, now) - Date.parse(c.granted) >= WEEK && now - counted <= OLD_MS && spent === 0 && !c.loose)
        o.post("unspent " + c.id, `${who} has had ${money(c.usd)} since ${when(Date.parse(c.granted))} and nothing was spent from it. It ends ${when(ends)}.`);
      // Every key of its own: a second one must not wait behind the first.
      for (const file of c.files) {
        const key = keyOf({ ...c, files: [file] }, block.ends, now, WEEK + 1);
        if (!key?.expires) continue;
        const end = Date.parse(key.expires);
        o.post(`key ${file} ${key.expires}`, `the key ${file} of ${who} ${end <= now ? "ended" : "ends"} ${when(end)}.`);
      }
    }
    say(running.length + " running, checked");
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    say(`failed (${typeof code === "string" && /^[A-Z_]{1,30}$/.test(code) ? code : "unusable data"}), next run tries again`);
    return timedOut(error);
  }
}
