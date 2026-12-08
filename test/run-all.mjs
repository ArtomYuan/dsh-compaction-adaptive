/**
 * Run every suite, reporting each exit code (stdio inherited to dodge pipe limits).
 */
import { spawnSync } from 'node:child_process'

const suites = ['policy', 'route-registration', 'chunking', 'checkpoint', 'adaptive-chunking', 'shrink', 'insight', 'projection']
const failed = []
for (const suite of suites) {
  const result = spawnSync(process.execPath, [`test/${suite}.test.mjs`], { stdio: 'inherit' })
  if (result.status !== 0) failed.push(`${suite}=${result.status}`)
}
console.log(failed.length === 0 ? 'ALL SUITES PASS' : `FAILED: ${failed.join(', ')}`)
