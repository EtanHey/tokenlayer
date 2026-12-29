/** Is this hub account switched off? The hub says so by a flag, or by the account's status alone. */
export const isOff = (account: { disabled?: boolean; status?: string }) => !!account.disabled || account.status === "disabled";
