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

  app.get('/dl', (req, res) => {
    res.set('Content-Type', 'text/html; charset=utf-8')
    res.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name=viewport content="width=device-width,initial-scale=1"><title>汽水音乐下载</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:linear-gradient(135deg,#0f2027,#203a43,#2c5364);color:#fff;padding:20px}.card{width:100%;max-width:480px;background:rgba(255,255,255,.08);backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.15);border-radius:24px;padding:36px 28px;box-shadow:0 20px 50px rgba(0,0,0,.35);text-align:center}h1{margin:0 0 8px;font-size:32px;letter-spacing:1px}.sub{margin:0 0 24px;color:rgba(255,255,255,.65);font-size:14px}textarea{width:100%;border:none;outline:none;border-radius:16px;padding:14px 16px;font-size:16px;resize:vertical;background:rgba(255,255,255,.92);color:#222}button{margin-top:18px;width:100%;border:none;cursor:pointer;border-radius:999px;padding:14px 30px;font-size:18px;font-weight:600;color:#fff;background:linear-gradient(90deg,#00c6ff,#0072ff);box-shadow:0 10px 24px rgba(0,114,255,.4)}button:active{transform:scale(.98)}#s{min-height:22px;margin:18px 0 0;color:rgba(255,255,255,.85);font-size:15px;word-break:break-all}</style></head><body><main class="card"><h1>汽水音乐下载</h1><p class="sub">粘贴汽水音乐分享链接，一键下载</p><textarea id=u rows=4 placeholder="粘贴汽水音乐分享链接"></textarea><button id=b>下载</button><p id=s></p></main><script>
b.onclick=async()=>{s.textContent='解析中...';try{
let r=await(await fetch('/dl/resolve?url='+encodeURIComponent(u.value))).json();
let id=r.data.track_id;
let info=await(await fetch('/download/url?track_id='+id)).json();
s.textContent='下载中: '+info.data.name;
let f=await(await fetch('/download/file',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({track_id:id})})).json();
let bin=atob(f.data.audio_base64);let arr=new Uint8Array(bin.length);
for(let i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);
let a=document.createElement('a');a.href=URL.createObjectURL(new Blob([arr],{type:'audio/mp4'}));
a.download=info.data.name+'.m4a';a.click();s.textContent='已下载: '+info.data.name;
}catch(e){s.textContent='失败: '+e.message}}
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
