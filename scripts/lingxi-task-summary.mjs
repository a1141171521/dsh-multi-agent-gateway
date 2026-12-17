import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// Accept the redacted desktop summary, never a browser session or raw capture.
export function summarizeLingxiTasks(input) {
  const summaries = (Array.isArray(input) ? input : [input]).filter(row => row?.name === 'tasks')
  if (summaries.length !== 1) throw new Error('Expected one task snapshot.')
  const snapshot = summaries[0]
  if (snapshot.httpStatus !== 200 || snapshot.result !== 'ok' || snapshot.v7code !== 0) {
    throw new Error('The task snapshot did not report success.')
  }
  if (!Array.isArray(snapshot.tasks) || snapshot.tasks.length !== snapshot.taskCount) {
    throw new Error('Incomplete task snapshot.')
  }

  const counts = { claimable: 0, available: 0, incomplete: 0, claimed: 0, unknown: 0 }
  const seen = new Set()
  let dailyCheckIn = null
  for (const row of snapshot.tasks) {
    const key = typeof row?.key === 'string' ? row.key.trim() : ''
    if (!key || seen.has(key)) throw new Error('Missing or duplicate task key.')
    seen.add(key)
    const status = typeof row.status === 'string' && Object.hasOwn(counts, row.status) ? row.status : 'unknown'
    counts[status]++
    if (key === 'daily_check_in') dailyCheckIn = status
  }

  // A snapshot may omit the cumulative total. Task status alone never establishes a payout.
  const credits = snapshot.total_claimed_credits ?? null
  if (credits !== null && (!Number.isFinite(credits) || credits < 0)) {
    throw new Error('Invalid cumulative credit total.')
  }
  return { taskCount: seen.size, counts, dailyCheckIn, totalClaimedCredits: credits }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8').replace(/^\uFEFF/, ''))
    const [first] = Array.isArray(input) ? input : [input]
    const summarize = first?.name === 'plans' ? summarizeLingxiPlans : summarizeLingxiTasks
    console.log(JSON.stringify(summarize(input), null, 2))
  } catch {
    // JSON parser diagnostics can include the original input.
    console.error('Invalid or unreadable snapshot. Expected one successful redacted tasks or plans summary.')
    process.exitCode = 1
  }
}

/**
 * Parse the redacted `plans` summary recorded from the signed-in desktop session.
 * It reports directory *shape* only; seeing a model never establishes that DSH
 * may call it, so this deliberately returns no routing or credential data.
 */
export function summarizeLingxiPlans(input) {
  const summaries = (Array.isArray(input) ? input : [input]).filter(row => row?.name === 'plans')
  if (summaries.length !== 1) throw new Error('Expected one plans snapshot.')
  const snapshot = summaries[0]
  if (snapshot.httpStatus !== 200 || snapshot.result !== 'ok' || snapshot.v7code !== 0) {
    throw new Error('The plans snapshot did not report success.')
  }
  if (!Array.isArray(snapshot.models) || snapshot.models.length !== snapshot.modelCount) {
    throw new Error('Incomplete plans snapshot.')
  }

  const seen = new Set()
  const models = snapshot.models.map((row) => {
    const key = typeof row?.key === 'string' ? row.key.trim() : ''
    if (!key || seen.has(key)) throw new Error('Missing or duplicate model key.')
    seen.add(key)
    for (const field of ['maxContextTokens', 'maxInputTokens', 'maxNewTokens', 'multiplier']) {
      const value = row[field]
      if (value !== undefined && value !== null && (!Number.isFinite(value) || value < 0)) {
        throw new Error(`Invalid ${field} for ${key}.`)
      }
    }
    const efforts = Array.isArray(row.reasoningEfforts) ? row.reasoningEfforts.filter(v => typeof v === 'string' && v.trim() !== '') : []
    if (row.reasoningEfforts !== undefined && !Array.isArray(row.reasoningEfforts)) {
      throw new Error(`Invalid reasoningEfforts for ${key}.`)
    }
    const modalities = Array.isArray(row.inputModalities) ? row.inputModalities.filter(v => v === 'text' || v === 'image') : []
    return {
      key,
      name: typeof row.name === 'string' && row.name.trim() !== '' ? row.name.trim() : key,
      multiplier: Number.isFinite(row.multiplier) ? row.multiplier : null,
      inputModalities: modalities,
      supportsImage: modalities.includes('image'),
      maxContextTokens: Number.isFinite(row.maxContextTokens) ? row.maxContextTokens : null,
      maxInputTokens: Number.isFinite(row.maxInputTokens) ? row.maxInputTokens : null,
      maxNewTokens: Number.isFinite(row.maxNewTokens) ? row.maxNewTokens : null,
      reasoningEfforts: efforts,
    }
  })
  return {
    planCount: Number.isFinite(snapshot.planCount) ? snapshot.planCount : null,
    modelCount: models.length,
    imageModels: models.filter(row => row.supportsImage).map(row => row.key),
    models,
  }
}