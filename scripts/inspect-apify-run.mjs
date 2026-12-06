import { inspectApifyRun, InspectionError } from './apify-run-inspection.ts';

try {
  const result = await inspectApifyRun(process.argv[2] ?? '', process.env.APIFY_TOKEN ?? '');
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof InspectionError ? error.message : 'Could not inspect the Apify run.');
  process.exitCode = 1;
}
