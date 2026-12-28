import crypto from 'node:crypto'
                                                                                                                          

                                     
            
                          
                   
                                       
 

export class QwenAuthError extends Error {
           kind           
  constructor(message        , kind           ) { super(message); this.name = 'QwenAuthError'; this.kind = kind }
}

function text(value         )         { return typeof value === 'string' ? value.trim() : '' }
function expiry(credentials                    )                     {
  if (typeof credentials.expiresAt === 'number' && Number.isFinite(credentials.expiresAt)) return credentials.expiresAt
  try {
    const value = JSON.parse(Buffer.from(text(credentials.token).split('.')[1] ?? '', 'base64url').toString('utf8')).exp
    return typeof value === 'number' && Number.isFinite(value) ? value * 1000 : undefined
  } catch { return undefined }
}

/** 登录令牌与 MaaS key 分开管理；轮换前落盘意图，避免崩溃后重放旧 refresh token。 */
export class QwenSessionRefresh {
                   pending = new Map                                     ()
                   failures = new Map                                                 ()
                   profile                    
  constructor(profile                    ) { this.profile = profile }

  canRefresh(credentials                    )          {
    if (!text(credentials.token) || !text(credentials.refreshToken) || credentials.refreshAttempt || credentials.refreshRejected) return false
    const protocol = text(credentials.authProtocol)
    if (protocol === '' || protocol === 'device-token') return credentials.authSchemaVersion !== 2
    return this.profile.id === 'qianwen' && protocol === 'native-oauth-iam-business'
      && text(credentials.oauthClientId) === 'qwenwork-desktop-app'
  }

          signature(record               , credentials                    )         {
    return record.id + ':' + crypto.createHash('sha256').update(JSON.stringify([
      credentials.token, credentials.refreshToken, credentials.apiOrigin, credentials.authProtocol,
      credentials.oauthClientId, credentials.oauthRedirectUri,
    ])).digest('hex')
  }

  async ensure(record               , credentials                    , ctx                , force = false)                              {
    if (text(record.credentials.token) && record.credentials.token !== credentials.token) return record.credentials
    const key = this.signature(record, credentials)
    const pending = this.pending.get(key)
    if (pending) return pending
    if (credentials.refreshAttempt === key || credentials.refreshRejected === key) {
      throw new QwenAuthError('The previous token rotation was rejected or has an unknown outcome; sign in again.', 'auth')
    }
    if (!this.canRefresh(credentials)) return credentials
    const due = expiry(credentials)
    if (!force && (due === undefined || due - ctx.now() > 300_000)) return credentials
    const failed = this.failures.get(key)
    if (failed && failed.until > ctx.now()) throw failed.error
    const job = this.rotate(record, credentials, ctx, key).finally(() => {
      if (this.pending.get(key) === job) this.pending.delete(key)
    })
    this.pending.set(key, job)
    return job
  }

          save(record               , patch                    , ctx                )       {
    if (ctx.onCredentialsRefreshed) ctx.onCredentialsRefreshed(record.id, patch)
    Object.assign(record.credentials, patch)
  }

          async rotate(record               , credentials                    , ctx                , key        )                              {
    const native = credentials.authProtocol === 'native-oauth-iam-business'
    const origin = text(credentials.apiOrigin) || this.profile.defaultApiOrigin
    const payload                         = { refresh_token: text(credentials.refreshToken) }
    if (text(credentials.oauthClientId) && text(credentials.oauthRedirectUri)) {
      payload.client_id = text(credentials.oauthClientId)
      payload.redirect_uri = text(credentials.oauthRedirectUri)
    }
    const requestBody = native
      ? new URLSearchParams({ grant_type: 'refresh_token', client_id: text(credentials.oauthClientId), refresh_token: text(credentials.refreshToken) }).toString()
      : JSON.stringify(payload)
    this.save(record, { ...credentials, refreshAttempt: key }, ctx)
    const generation = record.credentials
    const tokenBefore = generation.token
    const refreshBefore = generation.refreshToken
    let result            
    try {
      result = await ctx.http(native ? `${this.profile.webOrigin}/auth/oauth/token` : `${origin.replace(/\/+$/, '')}/api/v1/deviceToken/refresh`, {
        method: 'POST',
        headers: {
          ...this.profile.clientHeaders,
          'user-agent': `qoderwork/${this.profile.clientHeaders['X-QwenWork-Version'] ?? '2.1.0'}`,
          accept: 'application/json', 'x-request-id': crypto.randomUUID(),
          'content-type': native ? 'application/x-www-form-urlencoded' : 'application/json',
        },
        body: requestBody, timeoutMs: 30_000,
        // 原生 OAuth 刷新走 Web 域（国际版 qwenwork.ai）；该域曾解析到不可达 IP，
        // 传输层失败时允许换公共 DNS 备选地址重试，不影响其它上游。
        ...(native ? { publicDnsFallback: true } : {}),
      })
    } catch {
      throw new QwenAuthError('Token rotation outcome is unknown; sign in again before retrying.', 'auth')
    }
    if (record.credentials !== generation || record.credentials.token !== tokenBefore || record.credentials.refreshToken !== refreshBefore) {
      throw new QwenAuthError('Credentials changed during token rotation; retry with the new session.', 'aborted')
    }
    const body = result.body !== null && typeof result.body === 'object' ? result.body                            : {}
    const codeFailed = body.code !== undefined && ![0, '0', 'ok', 'OK'].includes(body.code                   )
    if (!result.ok || body.error || codeFailed) {
      const rejected = result.status === 401 || result.status === 403 || body.error === 'invalid_grant'
      const unknown = result.status === 0
      const kind            = rejected || unknown ? 'auth' : result.status === 429 ? 'rate_limit' : result.status >= 500 ? 'server' : 'bad_request'
      const error = new QwenAuthError(`Token refresh failed (HTTP ${result.status}); ${rejected || unknown ? 'sign in again.' : 'retry after the refresh cooldown.'}`, kind)
      this.save(record, rejected || unknown ? { refreshRejected: key, refreshAttempt: undefined } : { refreshAttempt: undefined }, ctx)
      this.failures.set(key, { until: ctx.now() + 5_000, error })
      throw error
    }
    const token = text(native ? body.access_token : body.device_token ?? body.token)
    const refreshToken = text(body.refresh_token)
    const absolute = typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : NaN
    const seconds = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0 ? body.expires_in : undefined
    const expiresAt = Number.isFinite(absolute) ? absolute : ctx.now() + (seconds ?? 3600) * 1000
    if (!token || !refreshToken || expiresAt <= ctx.now() || native && seconds === undefined) {
      throw new QwenAuthError('Token refresh returned incomplete rotation data; sign in again.', 'auth')
    }
    const patch                     = { token, refreshToken, expiresAt, refreshAttempt: undefined, refreshRejected: undefined }
    const next = { ...credentials, ...patch }
    this.save(record, next, ctx)
    this.failures.delete(key)
    ctx.log.debug('Qwen session token rotated and persisted.', `agent=${this.profile.id}`)
    return next
  }

  async request(record               , credentials                    , ctx                , url        , init          )                      {
    if (init.signal?.aborted) throw new QwenAuthError('Request cancelled.', 'aborted')
    let current = await this.ensure(record, credentials, ctx)
    const send = async () => {
      if (init.signal?.aborted) throw new QwenAuthError('Request cancelled.', 'aborted')
      const generation = record.credentials
      const previousToken = generation.token
      const response = await ctx.http(url, {
        ...init,
        headers: { ...init.headers, authorization: `Bearer ${text(current.token)}` },
        // 余额等接口在 Web 域；本机 DNS 偶发把域名解析到不可达 IP，允许传输层失败后换公共 DNS 地址重试。
        publicDnsFallback: true,
      })
      if (record.credentials !== generation || record.credentials.token !== previousToken) {
        throw new QwenAuthError('Credentials changed during the request; retry with the new session.', 'aborted')
      }
      return response
    }
    let result = await send()
    if (init.signal?.aborted || !(result.status === 401 && result.kind !== 'risk_control') || !this.canRefresh(current)) return result
    const latest = record.credentials
    current = text(latest.token) && latest.token !== current.token
      ? latest : await this.ensure(record, current, ctx, true)
    result = await send()
    return result
  }
}


//# sourceURL=src/adapters/qwen-session.ts