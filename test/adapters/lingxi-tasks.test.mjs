/**
 * 灵犀任务中心 / 签到 / 智点余额。
 *
 * 端点是真机抓的，不是猜的 —— 契约万一变了，这里会先红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const {
  LINGXI_CHECK_IN_KEY,
  claimLingxiTask,
  fetchLingxiBalance,
  fetchLingxiTasks,
  isTaskRoundDue,
  localDateString,
  runLingxiTaskRound,
} = await import('../../lib/adapters/lingxi-tasks.js')

const live = JSON.parse(readFileSync('test/fixtures/lingxi-tasks-live.json', 'utf8'))

/** 记录调用并回预设响应的假 http。 */
function fakeHttp(responses) {
  const calls = []
  const http = async (url, options) => {
    calls.push({ url, options })
    for (const [match, reply] of responses) {
      if (url.includes(match)) return typeof reply === 'function' ? reply(url, options) : reply
    }
    return { ok: false, status: 404, body: {}, message: 'unmuted' }
  }
  return { http, calls }
}

const okJson = (body) => ({ ok: true, status: 200, body })

test('Lingxi tasks: 端点与查询串必须和客户端一致', async () => {
  const { http, calls } = fakeHttp([['/api/public/v1/tasks/use_lingxi_client/claim', okJson({
    data: { task_key: 'use_lingxi_client', reward_amount: 800, total_claimed_credits: 800 }, result: 'ok', v7code: 0,
  })]])
  const outcome = await claimLingxiTask('wps_sid=x', 'use_lingxi_client', {}, http)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.reward, 800)
  assert.equal(calls[0].url, 'https://lingxi.wps.cn/api/public/v1/tasks/use_lingxi_client/claim')
  assert.equal(calls[0].options.method, 'POST')
})

test('Lingxi tasks: 签到必须带 date，缺了上游会判 InvalidArgument', async () => {
  const { http, calls } = fakeHttp([['daily_check_in', okJson({
    data: { task_key: 'daily_check_in', reward_amount: 100, total_claimed_credits: 1100 }, result: 'ok', v7code: 0,
  })]])
  const outcome = await claimLingxiTask('c', LINGXI_CHECK_IN_KEY, { date: '2026-12-16' }, http)
  assert.equal(outcome.ok, true)
  assert.match(calls[0].url, /\?date=2026-12-16$/)
})

test('Lingxi tasks: HTTP 200 但 v7code 非 0 仍算失败', async () => {
  const { http } = fakeHttp([['claim', okJson({
    result: 'CreditInsufficient', v7code: 40337, msg: '权益不足', hint: '权益不足',
  })]])
  const outcome = await claimLingxiTask('c', 'x', {}, http)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.failure, 'quota')
})

test('Lingxi tasks: 风控不能混进 auth，否则用户只看到「密钥无效」', async () => {
  const { http } = fakeHttp([['claim', okJson({ result: 'RiskControl', v7code: 400, msg: '需要验证' })]])
  const outcome = await claimLingxiTask('c', 'x', {}, http)
  assert.equal(outcome.failure, 'risk_control')
})

test('Lingxi tasks: 真实响应能解析出四条任务与可领列表', async () => {
  const { http } = fakeHttp([['/api/public/v1/tasks', okJson(live)]])
  const list = await fetchLingxiTasks('c', http)
  assert.ok(!('ok' in list), 'list 不该是失败结果')
  assert.equal(list.tasks.length, 4)
  assert.equal(list.totalClaimedCredits, 0)
  const claimable = list.tasks.filter((t) => t.status === 'claimable').map((t) => t.task_key)
  assert.deepEqual(claimable, ['try_expert_mode', 'use_lingxi_client'])
})

test('Lingxi tasks: 余额读 total_balance', async () => {
  const { http } = fakeHttp([['credits/balance', okJson({
    data: { total_balance: 1100, total_bonus: 1100, total_purchased: 0 }, result: 'ok', v7code: 0,
  })]])
  const balance = await fetchLingxiBalance('c', http)
  assert.equal(balance.total, 1100)
  assert.equal(balance.bonus, 1100)
})

test('Lingxi tasks: 一轮只领 claimable，incomplete 不碰', async () => {
  const claimed = []
  const { http } = fakeHttp([
    // 具体规则一律排在通用规则之前 —— 首次匹配优先，顺序就是语义。
    ['daily_check_in/claim', () => {
      claimed.push('daily_check_in')
      return okJson({ data: { task_key: 'daily_check_in', reward_amount: 100, total_claimed_credits: 100 }, result: 'ok', v7code: 0 })
    }],
    ['/claim', (url) => {
      const key = /tasks\/([^/?]+)\/claim/.exec(url)[1]
      claimed.push(key)
      return okJson({ data: { task_key: key, reward_amount: 100, total_claimed_credits: 100 }, result: 'ok', v7code: 0 })
    }],
    ['credits/balance', okJson({ data: { total_balance: 1000, total_bonus: 1000, total_purchased: 0 }, result: 'ok', v7code: 0 })],
    ['/api/public/v1/tasks', okJson(live)],
  ])
  const round = await runLingxiTaskRound('c', { now: new Date('2026-12-16T10:00:00'), gapMs: 0, http })
  assert.deepEqual(claimed.sort(), ['daily_check_in', 'try_expert_mode', 'use_lingxi_client'].sort())
  assert.ok(!claimed.includes('try_group_chat'), 'incomplete 的任务不能被领')
  assert.equal(round.balance.total, 1000)
})

test('Lingxi tasks: 今天已签就不重复签', async () => {
  const signed = structuredClone(live)
  signed.tasks[0].status = 'claimed'
  const claimed = []
  const { http } = fakeHttp([
    ['/api/public/v1/tasks', okJson(signed)],
    ['/credits/balance', okJson({ data: { total_balance: 100, total_bonus: 100, total_purchased: 0 }, result: 'ok', v7code: 0 })],
    ['claim', (url) => {
      claimed.push(/tasks\/([^/?]+)\/claim/.exec(url)[1])
      return okJson({ data: { task_key: 'x', reward_amount: 1 }, result: 'ok', v7code: 0 })
    }],
  ])
  await runLingxiTaskRound('c', { now: new Date('2026-12-16T10:00:00'), gapMs: 0, http })
  assert.ok(!claimed.includes('daily_check_in'))
})

test('Lingxi tasks: 本地日期按本地时区，不是 UTC', () => {
  const d = new Date(2026, 11, 16, 23, 30, 0)
  assert.equal(localDateString(d), '2026-12-16')
  assert.equal(isTaskRoundDue('2026-12-15', d), true)
  assert.equal(isTaskRoundDue('2026-12-16', d), false)
})