import { homedir } from 'node:os';
import { join } from 'node:path';
import { publishM4Threads } from './thread-transfer';
import { queueVendorTransfer } from './vendor-queue';
import type { VendorEnvelope } from './vendor-transfer';

const config = join(homedir(), '.config/tokenlayer');
export const transferVendors = (snapshot: VendorEnvelope, at: number) => queueVendorTransfer(config, snapshot, at);
export const publishThreads = () => publishM4Threads(join(config, '.threads-m4-sent'));
