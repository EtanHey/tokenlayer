import { homedir } from 'node:os';
import { join } from 'node:path';
import { publishM4Threads } from './thread-transfer';
import { API_SPEND } from './api-credits';
import { creditsBlock, endHung } from './api-credits-m4';
import { queueVendorTransfer } from './vendor-queue';
import type { VendorEnvelope } from './vendor-transfer';

const config = join(homedir(), '.config/tokenlayer');
export const apiCredits = () => creditsBlock(config, API_SPEND, Date.now());
export { endHung };
export const transferVendors = (snapshot: VendorEnvelope, at: number, api?: unknown) => queueVendorTransfer(config, snapshot, at, undefined, api);
export const publishThreads = () => publishM4Threads(join(config, '.threads-m4-sent'));
