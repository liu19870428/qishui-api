require('dotenv').config()
const fs = require('fs')
const path = require('path')
const express = require('express')
const config = require('./src/config')
const { QishuiClient } = require('./src/qishuiClient')
const { HttpError, ValidationError } = require('./src/errors')
const { ok, fail } = require('./src/response')
const { sanitizeForExternal } = require('./src/redaction')

async function getModuleDefinitions(modulesPath) {
  const files = await fs.promises.readdir(modulesPath)
  return files
    .filter((file) => file.endsWith('.js'))
    .sort()
    .map((file) => {
      const modulePath = path.join(modulesPath, file)
      const moduleHandler = require(modulePath)
      const route = moduleHandler.route || `/${file.replace(/\.js$/i, '').replace(/_/g, '/')}`
      return { file, route, moduleHandler }
    })
}

function createTraceId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function mergeInput(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  return {
    ...req.query,
    ...body,
    body,
  }
}

function resolveCors(req) {
  const origins = config.corsAllowOrigin.split(',').map((origin) => origin.trim()).filter(Boolean)
  if (origins.includes('*')) return { origin: '*', credentials: false }
  const requestOrigin = req.headers.origin
  if (requestOrigin && origins.includes(requestOrigin)) return { origin: requestOrigin, credentials: true }
  if (!requestOrigin && origins.length === 1) return { origin: origins[0], credentials: true }
  return { origin: '', credentials: false }
}

function setCorsHeaders(req, res) {
  const cors = resolveCors(req)
  const headers = {
    'Access-Control-Allow-Headers': 'X-Requested-With,Content-Type,Cookie',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
  }
  if (cors.origin) headers['Access-Control-Allow-Origin'] = cors.origin
  if (cors.credentials) headers['Access-Control-Allow-Credentials'] = 'true'
  res.set(headers)
}

async function constructServer({ authMode, carAuth } = {}) {
  const app = express()
  const modulesPath = path.join(__dirname, 'module')
  const moduleDefs = await getModuleDefinitions(modulesPath)
  const client = new QishuiClient({ authMode, carAuth })
  app.use(['/auth', '/me'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  app.set('trust proxy', true)
  app.use((req, res, next) => {
    const suppliedTraceId = String(req.headers['x-trace-id'] || '').trim()
    req.traceId = /^[A-Za-z0-9._-]{1,64}$/.test(suppliedTraceId) ? suppliedTraceId : createTraceId()
    setCorsHeaders(req, res)
    if (req.method === 'OPTIONS') return res.status(204).end()
    next()
  })
  // Assign tracing and CORS before body parsing so malformed requests still
  // receive the same JSON error envelope as valid requests.
  app.use(express.json({ limit: '1mb' }))
  app.use(express.urlencoded({ extended: false, limit: '1mb' }))

  app.get('/', (req, res) => {
    res.json(ok({
      name: 'qishui-api',
      version: require('./package.json').version,
      routes: moduleDefs.map((item) => item.route),
    }, req.traceId))
  })

  app.get('/dl/file', async (req, res) => {
    try {
      const base = 'http://127.0.0.1:' + (process.env.PORT || 3300)
      const r = await (await fetch(base + '/dl/resolve?url=' + encodeURIComponent(req.query.url || ''))).json()
      const id = r.data.track_id
      const info = await (await fetch(base + '/download/url?track_id=' + id)).json()
      const audio = await fetch(info.data.audio_url)
      res.set('Content-Type', 'audio/mp4')
      res.set('Content-Disposition', 'attachment; filename*=UTF-8\'\'' + encodeURIComponent(info.data.name + '.m4a'))
      const len = audio.headers.get('content-length')
      if (len) res.set('Content-Length', len)
      const { Readable } = require('stream')
      Readable.fromWeb(audio.body).pipe(res)
    } catch (e) { res.status(500).send('下载失败: ' + e.message) }
  })
  app.get('/dl', (req, res) => {
    res.set('Content-Type', 'text/html; charset=utf-8')
    res.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name=viewport content="width=device-width,initial-scale=1"><title>汽水音乐下载</title><style>*{box-sizing:border-box}html,body{margin:0;height:100%;background:#000;overflow:hidden;font-family:sans-serif}.stage{position:fixed;inset:0}.stage img{width:100%;height:100%;object-fit:contain;display:block;background:#000}textarea#u{position:absolute;left:18%;top:47%;width:64%;height:6%;background:transparent;border:none;outline:none;color:#adff2f;font-size:16px;padding:8px;resize:none;text-shadow:0 0 6px rgba(173,255,47,.8)}textarea#u::placeholder{color:rgba(173,255,47,.55)}button#b{position:absolute;left:18%;top:55%;width:64%;height:7%;background:transparent;border:none;cursor:pointer;color:transparent;font-size:18px}#s{position:absolute;left:18%;top:63%;width:64%;text-align:center;color:#adff2f;margin:0;font-size:15px;text-shadow:0 0 8px #7fff00}</style></head><body><div class="stage"><img src="https://raw.githubusercontent.com/liu19870428/qishui-api/main/bg.webp" alt=""><textarea id=u placeholder="粘贴汽水音乐分享链接"></textarea><button id=b aria-label="下载">下载</button><p id=s></p></div><script>
b.onclick=()=>{s.textContent='已开始下载，看浏览器下载进度';location.href='/dl/file?url='+encodeURIComponent(u.value)}
</script></body></html>`)
  })
  app.get('/health', (req, res) => {
    res.json(ok({ status: 'ok' }, req.traceId))
  })

  app.get('/api/list', (req, res) => {
    res.json(ok(moduleDefs.map((item) => ({ route: item.route, file: item.file })), req.traceId))
  })

  for (const item of moduleDefs) {
    const routeHandler = async (req, res, next) => {
      try {
        if (item.moduleHandler.bodyOnly && Object.keys(req.query || {}).length) {
          throw new ValidationError('敏感参数必须放在 POST JSON body 中')
        }
        const data = await item.moduleHandler(mergeInput(req), {
          req,
          client,
          cookie: req.headers.cookie || '',
          traceId: req.traceId,
        })
        if (data && typeof data === 'object' && data.status && data.body) {
          return res.status(data.status).json(data.body)
        }
        return res.json(ok(data, req.traceId))
      } catch (error) {
        return next(error)
      }
    }
    const methods = Array.isArray(item.moduleHandler.methods) && item.moduleHandler.methods.length ? item.moduleHandler.methods : ['get', 'post']
    for (const method of methods) app[method.toLowerCase()](item.route, routeHandler)
  }

  app.use((req, res) => {
    res.status(404).json(fail(40400, '接口不存在', req.traceId, { path: req.path }))
  })

  app.use((error, req, res, _next) => {
    // Express/body-parser reports malformed JSON as a generic error. Treat it
    // as a client error so callers can correct the request without retrying.
    const malformedJson = error?.type === 'entity.parse.failed'
    const status = error instanceof HttpError ? error.status : malformedJson ? 400 : 500
    const code = error instanceof HttpError ? error.code : malformedJson ? 40001 : 50000
    const message = error instanceof HttpError ? error.message : malformedJson ? 'JSON 请求体格式无效' : '服务器内部错误'
    res.status(status).json(fail(code, message, req.traceId, sanitizeForExternal(error.details)))
  })

  return app
}

async function serveQishuiApi(options = {}) {
  const app = await constructServer(options)
  const port = options.port || config.port
  const host = options.host || config.host
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      console.log(`qishui-api listening on http://${host}:${port}`)
      resolve(server)
    })
    server.once('error', reject)
  })
}

module.exports = {
  constructServer,
  serveQishuiApi,
  getModuleDefinitions,
}
