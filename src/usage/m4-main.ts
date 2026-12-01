import { homedir } from 'node:os';
import { join } from 'node:path';
import { publishM4Threads } from './thread-transfer';

await publishM4Threads(join(homedir(), '.config/tokenlayer/.threads-m4-sent'));
