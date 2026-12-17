/**
 * Browser-assisted sign-in for platforms whose cookie is minted **inside a page**,
 * not by a POST the plugin can repeat.
 *
 * ## Why this exists
 *
 * WPS Lingxi mints `wps_sid` in `afterLogin.html`: the page itself calls
 * `/passport/singlesign` after WeChat hands back the `code`. A plain Node host
 * has no page, so the cookie was unreachable and the old flow ended in
 * "paste it yourself". That is not a login, it is homework.
 *
 * Chrome DevTools Protocol fixes exactly this. Launched with
 * `--remote-debugging-port`, a **browser-level** session exposes
 * `Storage.getCookies`, which reads the whole cookie jar regardless of origin
 * and returns `Set-Cookie` results the page received. The host therefore drives
 * a real browser: open the sign-in URL, poll `Storage.getCookies` for the target
 * cookie name, hand the value back.
 *
 * ## Deliberate constraints
 *
 *   - **A throwaway profile per attempt** (`mkdtemp`). The user's own Chrome
 *     profile is never touched, and closing the flow deletes the directory, so
 *     no long-lived WPS session is left on disk.
 *   - **Chrome or Edge only, both already installed on Windows.** No bundled
 *     browser, no download.
 *   - **CDP is spoken over the built-in `WebSocket`** (Node 22+). No `ws`
 *     dependency, matching the hand-rolled WebSocket client in `lingxi-ws.ts`.
 *   - **Every failure is named.** A missing browser, a port that never opens, a
 *     closed window and a timeout are four different errors; the caller reports
 *     the real one instead of a generic "login failed".
 */

import { spawn,                   } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Where a Chromium binary may live on Windows. First existing path wins. */
const CHROMIUM_CANDIDATES                    = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

/** Resolve an installed Chromium, or `undefined` when none is found. */
export function findChromium()                     {
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** One cookie row as CDP reports it. */
                     
              
               
                
              
                 
                 
                   
 

/** Minimal CDP connection: request/response over one WebSocket. */
class CdpConnection {
                   socket           
                   waiting = new Map                                                                               ()
          nextId = 1
          closed = false

          constructor(socket           ) {
    this.socket = socket
    socket.addEventListener('message', (event              ) => {
      let parsed                                                    
      try {
        parsed = JSON.parse(String(event.data))                 
      } catch {
        return
      }
      const id = parsed.id
      if (typeof id !== 'number') return
      const slot = this.waiting.get(id)
      if (slot === undefined) return
      this.waiting.delete(id)
      if (parsed.error !== undefined) {
        slot.reject(new Error(`cdp_call_failed: ${JSON.stringify(parsed.error)}`))
      } else {
        slot.resolve(parsed.result)
      }
    })
    socket.addEventListener('close', () => {
      this.closed = true
      for (const slot of this.waiting.values()) slot.reject(new Error('cdp_socket_closed'))
      this.waiting.clear()
    })
  }

  static async connect(url        , timeoutMs        )                         {
    const socket = new WebSocket(url)
    await new Promise      ((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('cdp_connect_timeout')), timeoutMs)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('cdp_connect_failed'))
      })
    })
    return new CdpConnection(socket)
  }

  send   (method        , params                          = {})             {
    if (this.closed) return Promise.reject(new Error('cdp_socket_closed'))
    const id = this.nextId
    this.nextId += 1
    return new Promise   ((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve                            , reject })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  close()       {
    if (this.closed) return
    this.closed = true
    try {
      this.socket.close()
    } catch {
      // Closing an already-dead socket is not an error worth surfacing.
    }
  }
}

/** A browser session that is alive and talking CDP. */
                                 
                                                          
                                 
     
                                                                   
    
                                                                               
                                                                              
                                                                        
                                                                              
                                               
     
                          
 

/** Options accepted by `openBrowserSession`. */
                                        
                                            
             
                                                                      
                           
                                                                     
                                    
 

const DEFAULT_STARTUP_TIMEOUT_MS = 20_000

async function readVersion(port        )                                                        {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`)
    if (!response.ok) return undefined
    const body = (await response.json())                                      
    if (typeof body.webSocketDebuggerUrl !== 'string') return undefined
    return { webSocketDebuggerUrl: body.webSocketDebuggerUrl }
  } catch {
    return undefined
  }
}

const sleep = (ms        )                => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Launch Chromium against a throwaway profile and connect over CDP.
 *
 * The port is chosen by the browser itself (`--remote-debugging-port=0`) and
 * read back from `DevToolsActivePort` in the profile directory. Picking a port
 * ourselves would mean racing every other process on the machine.
 */
export async function openBrowserSession(options                       )                          {
  const executable = findChromium()
  if (executable === undefined) throw new Error('chromium_not_found')

  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-login-'))
  const portFile = join(profileDir, 'DevToolsActivePort')

  const child               = spawn(
    executable,
    [
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--new-window',
      options.url,
    ],
    { stdio: 'ignore', windowsHide: false },
  )

  let disposed = false
  const dispose = async ()                => {
    if (disposed) return
    disposed = true
    // Order matters on Windows: `rmSync` on a live profile throws EPERM/EBUSY,
    // and that used to leave the whole directory behind. Wait for the exit
    // event first, with a hard cap so a hung process cannot block forever.
    await new Promise      ((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        // Still alive after the grace period: kill hard and stop waiting.
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
        resolve()
      }, 3_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        child.kill()
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
    // Chromium grandchildren can hold handles for a beat after the parent
    // exits, so retry the delete a few times before giving up.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(profileDir, { recursive: true, force: true })
        return
      } catch {
        await sleep(200)
      }
    }
    // Last resort: let the OS temp cleaner own it rather than throw at the user.
  }

  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  const deadline = Date.now() + startupTimeoutMs

  let port = 0
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await dispose()
      throw new Error('browser_exited_during_startup')
    }
    if (existsSync(portFile)) {
      // File content: first line is the port, second the browser ws path.
      const text = await import('node:fs').then((fs) => fs.readFileSync(portFile, 'utf8'))
      const first = text.split(/\r?\n/, 1)[0] ?? ''
      const parsed = Number.parseInt(first.trim(), 10)
      if (Number.isFinite(parsed) && parsed > 0) {
        port = parsed
        break
      }
    }
    await sleep(150)
  }

  if (port === 0) {
    await dispose()
    throw new Error('browser_debug_port_unavailable')
  }

  let version                                              
  while (Date.now() < deadline) {
    version = await readVersion(port)
    if (version !== undefined) break
    await sleep(150)
  }
  if (version === undefined) {
    await dispose()
    throw new Error('browser_debug_endpoint_unreachable')
  }

  // Chrome reports the ws URL with the host it bound to (127.0.0.1).
  const connection = await CdpConnection.connect(version.webSocketDebuggerUrl, 10_000).catch((error         ) => {
    return Promise.resolve(dispose()).then(() => {
      throw error instanceof Error ? error : new Error(String(error))
    })
  })

  options.onLaunched?.(child.pid ?? -1)

  return {
    async cookies()                       {
      const result = await connection.send                           ('Storage.getCookies')
      return Array.isArray(result.cookies) ? result.cookies : []
    },
    async dispose()                {
      connection.close()
      await dispose()
    },
  }
}

/** Filter a jar down to the cookies a request header should carry. */
export function cookiesToHeader(cookies             , domains                   )         {
  const wanted = domains.map((domain) => domain.toLowerCase())
  const pairs           = []
  for (const cookie of cookies) {
    const host = cookie.domain.replace(/^\./, '').toLowerCase()
    const matches = wanted.some((domain) => host === domain || host.endsWith(`.${domain}`))
    if (!matches) continue
    pairs.push(`${cookie.name}=${cookie.value}`)
  }
  return pairs.join('; ')
}


//# sourceURL=src/core/browser-login.ts