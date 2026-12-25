/** Is this one plain address: no spaces, no angle brackets, not over-long? */
export const plainEmail = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 254 && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(v);

/** A plain address that is also safe to paste after a command: nothing a shell or a terminal acts on. */
export const accountEmail = (v: unknown) => plainEmail(v) && /^\w[\w.%+-]*@[\w.-]+$/.test(v) ? v : null;
