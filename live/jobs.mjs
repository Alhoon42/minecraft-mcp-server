import { StopError, note } from './util.mjs';

/*
 * One background job at a time (a mining trip, a dig, a collecting run), plus short direct
 * commands (walk here). "Stop" halts all of them at once.
 */

const active = new Set(); // every token in use right now
let current = null;       // the background job, running or last finished

export function newToken(label = '') {
  const tok = {
    label,
    stopped: false,
    reason: '',
    check() { if (this.stopped) throw new StopError(this.reason || 'stopped'); },
  };
  active.add(tok);
  return tok;
}
export function endToken(tok) { active.delete(tok); }

export function isBusy() { return !!current?.running; }
export function currentJob() { return current; }

/** Start a background job. `fn(job)` does the work and returns the final message. */
export function startJob(name, fn) {
  if (current?.running) throw new Error(`Already busy with "${current.name}". Stop that first.`);
  const tok = newToken(name);
  const job = { name, tok, running: true, message: 'starting', startedAt: Date.now(), count: 0, target: 0, result: '' };
  current = job;
  note(`job start: ${name}`);
  (async () => {
    try {
      job.result = (await fn(job)) || 'Finished.';
    } catch (e) {
      if (e instanceof StopError) job.result = `Stopped (${e.message}).`;
      else { job.result = `Went wrong: ${e?.message ?? e}`; note(`job error: ${e?.stack ?? e}`); }
    } finally {
      job.running = false;
      job.message = job.result;
      endToken(tok);
      note(`job end: ${name}: ${job.result}`);
    }
  })();
  return job;
}

/** Stop everything he's doing, right now. */
export function stopAll(bot, reason = 'you told me to stop') {
  for (const tok of active) { tok.stopped = true; tok.reason = reason; }
  if (!bot) return;
  try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
  try { bot.stopDigging(); } catch { /* ignore */ }
  try { bot.clearControlStates(); } catch { /* ignore */ }
}

export function statusText() {
  if (!current) return 'No job has been started.';
  const mins = Math.round((Date.now() - current.startedAt) / 60000);
  return `${current.running ? 'RUNNING' : 'NOT RUNNING'}: ${current.name} (${mins} min)\n` +
    `Status: ${current.message}${current.running && current.live ? `\n${current.live()}` : ''}`;
}
