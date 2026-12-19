// A detection thread's entry (ADR-061): it only serves analyseMessage() over
// its port. Its logic is serveAnalysis (detection-pool.ts), tested there.

import { parentPort } from 'node:worker_threads';
import { serveAnalysis } from './detection-pool.js';

serveAnalysis(parentPort!);
