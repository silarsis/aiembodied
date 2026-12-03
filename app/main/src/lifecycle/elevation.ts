import { execFileSync } from 'node:child_process';
import { app, dialog } from 'electron';

const ELEVATED_TITLE = 'aiembodied must not run as administrator';

const ELEVATED_MESSAGE =
  'Everything it starts (services, containers) would run elevated and normal tools could not stop them, ' +
  'and wslc would use a separate set of containers and volumes, splitting your memories. ' +
  'Close it and open it again normally (not with "Run as administrator").';

// Mandatory integrity level SIDs: High (an elevated token) and System.
const ELEVATED_LEVEL_SIDS = ['S-1-16-12288', 'S-1-16-16384'];

/** Runs `whoami /groups` and returns its output; throws when it fails. Replaced in tests. */
type RunWhoami = () => string;

const runWhoami: RunWhoami = () =>
  execFileSync('whoami', ['/groups'], { encoding: 'utf8', windowsHide: true });

/** True when this Windows process runs with a High or System integrity level. Always false elsewhere. */
function isElevated(platform: string = process.platform, run: RunWhoami = runWhoami): boolean {
  if (platform !== 'win32') return false;
  const groups = run();
  return ELEVATED_LEVEL_SIDS.some((sid) => groups.includes(sid));
}

/** Shows why the app will not start elevated and exits. Returns whether it did, so the caller starts nothing. */
export function exitIfElevated(
  platform: string = process.platform,
  run: RunWhoami = runWhoami,
): boolean {
  if (!isElevated(platform, run)) return false;
  dialog.showErrorBox(ELEVATED_TITLE, ELEVATED_MESSAGE);
  app.exit(1);
  return true;
}
