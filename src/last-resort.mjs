// Runs only when the cloud job failed or was cancelled. If the run already said its piece (posted
// the picture, or told the tool owner what went wrong) this does nothing. Otherwise the run was
// killed, timed out or crashed before it could speak, and this sends one plain note so that a
// missing screenshot never goes unnoticed. Needs no browser and no installed packages.

import { existsSync } from 'node:fs';
import { post, reportedMarker } from './deliver.mjs';

const argv = process.argv.slice(2);
const bank = (argv.includes('--bank') ? argv[argv.indexOf('--bank') + 1] : 'FCB').toUpperCase();

if (existsSync(reportedMarker())) {
  console.log('The run already reported; nothing to add.');
} else {
  try {
    await post(process.env.PPBOT_TEAMS_WEBHOOK || '', {
      bank,
      status: 'error',
      title: `${bank} - the cloud run stopped before it could report (cancelled, timed out or crashed)`,
      routeKey: '',
      message: 'Nothing was posted to the group. Please check the portal by hand; the GitHub Actions run has the details.',
      receivedAt: '',
      shots: [],
    });
    console.log('Told the tool owner that this run stopped early.');
  } catch (err) {
    console.log(`::error::This run stopped early and that could not be reported to Teams either. ${err.message}`);
  }
}
