/** Is this one plain address: no spaces, no angle brackets, not over-long? The dashboard has the same rule (dashboard/identity.ts). */
export const plainEmail = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 254 && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(v);

/** Only the domains that the email rule in redact.ts removes whole, so an address we name never stays readable in a log. */
export const accountDomain = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
/** A plain address that is also safe to paste after a command: nothing a shell or a terminal acts on. */
export const accountEmail = (v: unknown) =>
  plainEmail(v) && /^\w[\w.%+-]*@/.test(v) && accountDomain.test(v.slice(v.indexOf("@") + 1)) ? v : null;
