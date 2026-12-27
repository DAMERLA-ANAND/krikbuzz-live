import { parentPort, workerData } from 'node:worker_threads';
import bcrypt from 'bcryptjs';

// Keep the CPU work off the event loop that sends live deliveries.
const { password, hash } = workerData;
parentPort.postMessage(hash === undefined
  ? bcrypt.hashSync(password, 12)
  : bcrypt.compareSync(password, hash));
