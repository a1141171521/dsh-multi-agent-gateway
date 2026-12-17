/**
 * Minimal RFC 6455 WebSocket client over `node:tls`.
 *
 * Why not the platform `WebSocket`: the Lingxi completion channel authenticates
 * purely through request headers (`Cookie`, `Origin`, `x-cc-agent-version`, a
 * desktop user agent). The WHATWG `WebSocket` constructor accepts no headers,
 * and `undici` exposes none either, so a hand-rolled client is the only way to
 * speak this channel from a plugin host process.
 *
 * Scope is deliberately narrow: text frames out, text frames in, plus the two
 * control frames an upstream actually sends (`ping`, `close`). No extensions,
 * no compression, no fragmentation reassembly beyond what a server may split.
 *
 * Observed against `wss://lingxi.wps.cn` on 2026-12-16: handshake is a plain
 * 101 with no `Sec-WebSocket-Protocol` echo, and frames are unmasked
 * server-to-client JSON text.
 */

import { connect as tlsConnect,                } from 'node:tls'
import { randomBytes } from 'node:crypto'

const OPCODE_CONTINUATION = 0x0
const OPCODE_TEXT = 0x1
const OPCODE_BINARY = 0x2
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const MAX_FRAME_BYTES = 16 * 1024 * 1024

/** Callbacks the adapter supplies. All are optional; the client never throws into them. */
                                       
                                
                                                 
                                                               
                                  
 

                                      
                                                                                   
             
                                                                          
                   
                                
                             
 

/** One decoded server frame, before opcode dispatch. */
                        
                
                 
              
 

function encodeClientFrame(opcode        , payload        )         {
  const length = payload.length
  const mask = randomBytes(4)
  let header        
  if (length < 126) {
    header = Buffer.alloc(6)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | length
    mask.copy(header, 2)
  } else if (length < 65_536) {
    header = Buffer.alloc(8)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
    mask.copy(header, 4)
  } else {
    header = Buffer.alloc(14)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeUInt32BE(0, 2)
    header.writeUInt32BE(length, 6)
    mask.copy(header, 10)
  }
  const masked = Buffer.alloc(length)
  for (let index = 0; index < length; index += 1) {
    masked[index] = payload[index]  ^ mask[index % 4] 
  }
  return Buffer.concat([header, masked])
}

/** Mutable read cursor: `takeFrame` consumes from `buffer` in place. */
                       
                
 

/**
 * Pull one complete frame off the cursor, leaving any partial tail behind.
 * Returns `null` when the buffer holds a partial frame and more bytes are needed.
 */
function takeFrame(state             )                      {
  const buffer = state.buffer
  if (buffer.length < 2) return null
  const fin = (buffer[0]  & 0x80) !== 0
  const opcode = buffer[0]  & 0x0f
  const masked = (buffer[1]  & 0x80) !== 0
  let length = buffer[1]  & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return null
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return null
    const wide = buffer.readBigUInt64BE(2)
    if (wide > BigInt(MAX_FRAME_BYTES)) throw new Error('lingxi_ws_frame_too_large')
    length = Number(wide)
    offset = 10
  }
  let maskKey                    
  if (masked) {
    if (buffer.length < offset + 4) return null
    maskKey = buffer.subarray(offset, offset + 4)
    offset += 4
  }
  if (buffer.length < offset + length) return null
  let payload = buffer.subarray(offset, offset + length)
  if (maskKey !== undefined) {
    const unmasked = Buffer.alloc(length)
    for (let index = 0; index < length; index += 1) {
      unmasked[index] = payload[index]  ^ maskKey[index % 4] 
    }
    payload = unmasked
  }
  state.buffer = buffer.subarray(offset + length)
  return { opcode, payload: Buffer.from(payload), fin }
}

/**
 * A connected Lingxi completion socket.
 *
 * Lifecycle: `LingxiSocket.open()` resolves once the server answers 101; a
 * non-101 answer rejects with the status line so callers can classify it
 * (`401`/`403` = credential problem, `4xx` = routing, `5xx` = upstream).
 */
export class LingxiSocket {
                   socket           
                   handlers                      
          buffer         = Buffer.alloc(0)
          closed = false

          constructor(socket           , handlers                      , leftover        ) {
    this.socket = socket
    this.handlers = handlers
    if (leftover.length > 0) this.buffer = leftover

    socket.on('data', (chunk        ) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
      this.drain()
    })
    socket.on('error', (error       ) => {
      if (this.closed) return
      this.handlers.onError?.(error)
      this.finish(1006, error.message)
    })
    socket.on('close', () => {
      this.finish(1006, 'transport_closed')
    })
  }

  static open(options                     )                        {
    let parsed     
    try {
      parsed = new URL(options.url)
    } catch {
      return Promise.reject(new Error('lingxi_ws_invalid_url'))
    }
    if (parsed.protocol !== 'wss:') {
      return Promise.reject(new Error('lingxi_ws_requires_wss'))
    }
    const host = parsed.hostname
    const path = `${parsed.pathname}${parsed.search}`
    const key = randomBytes(16).toString('base64')
    const timeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS

    return new Promise              ((resolve, reject) => {
      let settled = false
      const socket = tlsConnect({ host, port: 443, servername: host }, () => {
        const lines = [
          `GET ${path} HTTP/1.1`,
          `Host: ${parsed.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          ...options.headers,
          '',
          '',
        ]
        socket.write(lines.join('\r\n'))
      })

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new Error('lingxi_ws_handshake_timeout'))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      let headerBuffer = Buffer.alloc(0)
      const onHandshakeData = (chunk        )       => {
        if (settled) return
        headerBuffer = Buffer.concat([headerBuffer, chunk])
        const boundary = headerBuffer.indexOf('\r\n\r\n')
        if (boundary < 0) {
          if (headerBuffer.length > 64 * 1024) {
            settled = true
            clearTimeout(timer)
            socket.destroy()
            reject(new Error('lingxi_ws_handshake_oversized'))
          }
          return
        }
        settled = true
        clearTimeout(timer)
        socket.removeListener('data', onHandshakeData)
        const head = headerBuffer.subarray(0, boundary).toString('latin1')
        const leftover = headerBuffer.subarray(boundary + 4)
        const statusLine = head.split('\r\n')[0] ?? ''
        const match = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine)
        if (match === null || match[1] !== '101') {
          socket.destroy()
          // Keep the status line verbatim: callers classify on it.
          reject(new Error(`lingxi_ws_handshake_rejected: ${statusLine}`))
          return
        }
        resolve(new LingxiSocket(socket, options.handlers, leftover))
      }
      socket.on('data', onHandshakeData)
      socket.on('error', (error       ) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  /** Queue one text frame. Silently ignored after close, matching browser `send` semantics. */
  sendText(text        )       {
    if (this.closed || this.socket.destroyed) return
    this.socket.write(encodeClientFrame(OPCODE_TEXT, Buffer.from(text, 'utf8')))
  }

  /** Send a close frame and tear the socket down. */
  close(code = 1000, reason = '')       {
    if (this.closed || this.socket.destroyed) return
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason, 'utf8'))
    payload.writeUInt16BE(code, 0)
    payload.write(reason, 2, 'utf8')
    this.socket.write(encodeClientFrame(OPCODE_CLOSE, payload))
    this.finish(code, reason)
    this.socket.destroy()
  }

          drain()       {
    const cursor              = { buffer: this.buffer }
    for (;;) {
      let frame                     
      try {
        frame = takeFrame(cursor)
      } catch (error) {
        this.buffer = cursor.buffer
        this.handlers.onError?.(error instanceof Error ? error : new Error('lingxi_ws_frame_error'))
        this.finish(1009, 'frame_too_large')
        this.socket.destroy()
        return
      }
      if (frame === null) break
      this.handleFrame(frame)
      if (this.closed) break
    }
    this.buffer = cursor.buffer
  }

          handleFrame(frame              )       {
    if (frame.opcode === OPCODE_CLOSE) {
      const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005
      const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : ''
      this.finish(code, reason)
      this.socket.destroy()
      return
    }
    if (frame.opcode === OPCODE_PING) {
      if (!this.socket.destroyed) {
        this.socket.write(encodeClientFrame(OPCODE_PONG, frame.payload))
      }
      return
    }
    if (frame.opcode === OPCODE_PONG) return
    if (frame.opcode === OPCODE_TEXT || frame.opcode === OPCODE_BINARY || frame.opcode === OPCODE_CONTINUATION) {
      if (!frame.fin) return
      if (frame.opcode === OPCODE_BINARY) return
      this.handlers.onText(frame.payload.toString('utf8'))
    }
  }

          finish(code        , reason        )       {
    if (this.closed) return
    this.closed = true
    this.handlers.onClose(code, reason)
  }
}

//# sourceURL=src/adapters/lingxi-ws.ts