/**
 * One line for a failed step. It used to be e.message cut at 200 chars, which ends inside the command path and
 * hid the cause (« Error: téléchargeme », 21/12) and every per-attempt line the child printed on stdout.
 * Now: the child's error lines (stderr) in full, then its last stdout lines, all on one line for poll.log.
 */
export function stepFailure(e, max = 1200) {
  const lines = (t) => String(t || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const err = lines(e.stderr).filter((l) => !/^at /.test(l)); // the cause, not the stack frames
  const out = lines(e.stdout).slice(-3);
  const why = e.killed ? [`tué après ${e.signal || 'délai'}`] : [];
  const parts = [...why, ...err, ...out];
  return (parts.length ? parts.join(' | ') : String(e.message)).slice(0, max);
}
