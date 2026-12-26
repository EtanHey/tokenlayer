// Canonical cumulative usage, so JSON key order cannot re-credit a refresh.
export const codexTotalSql = `toString(mapSort(JSONExtract(raw,'payload','info','total_token_usage','Map(String,UInt64)')))`;
