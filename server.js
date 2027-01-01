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

  let savedSessionCookie = ''
  app.post('/auth/qrcode/status', async (req, res, next) => {
    try {
      const data = await client.authQrcodeStatus(mergeInput(req))
      if (data && data.status === 'confirmed' && data.auth && data.auth.sessionid) {
        savedSessionCookie = 'sessionid=' + data.auth.sessionid + ';'
      }
      return res.json(ok(data, req.traceId))
    } catch (error) { return next(error) }
  })
  app.get('/dl/qr', (req, res) => {
    res.set('Content-Type', 'text/html; charset=utf-8')
    res.send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>扫码登录</title><style>body{margin:0;min-height:100vh;background:#000;color:#d8ffb0;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px}img{width:260px;height:260px;background:#fff;border-radius:12px}button{background:#1ed760;color:#001a08;border:0;border-radius:10px;padding:12px 28px;font-size:16px;font-weight:700}</style></head><body><h2>抖音扫码登录</h2><img id="qr" alt="二维码加载中"><div id="msg">加载中…</div><button onclick="load()">刷新二维码</button><script>let timer;async function load(){clearInterval(timer);document.getElementById('msg').textContent='加载中…';const r=await (await fetch('/auth/qrcode')).json();document.getElementById('qr').src=r.data.qrcode.startsWith('data:')?r.data.qrcode:'data:image/png;base64,'+r.data.qrcode;document.getElementById('msg').textContent='请用抖音扫码';const token=r.data.token;timer=setInterval(async()=>{try{const s=await (await fetch('/auth/qrcode/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})})).json();if(s.data&&s.data.status==='confirmed'){clearInterval(timer);document.getElementById('msg').textContent='登录成功，正在跳转…';setTimeout(()=>location.href='/dl',800);}}catch(e){}},2000)}load();</script></body></html>`)
  })
  app.get('/dl/file', async (req, res) => {
    try {
      const base = 'http://127.0.0.1:' + (process.env.PORT || 3300)
      const r = await (await fetch(base + '/dl/resolve?url=' + encodeURIComponent(req.query.url || ''))).json()
      const id = r.data.track_id
      const info = await (await fetch(base + '/download/url?track_id=' + id, { headers: savedSessionCookie ? { Cookie: savedSessionCookie } : {} })).json()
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
    res.send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>汽水音乐下载</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#000;color:#d8ffb0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;overflow:hidden}canvas{position:fixed;inset:0;z-index:0}.card{position:relative;z-index:1;width:70%;max-width:720px;background:rgba(0,60,20,.55);border:1px solid #39ff6a;border-radius:16px;box-shadow:0 0 24px rgba(57,255,106,.8),inset 0 0 18px rgba(57,255,106,.35);padding:36px 28px;text-align:center}h1{margin:0 0 24px;color:#c6ff7a;text-shadow:0 0 12px rgba(57,255,106,.9)}textarea{width:100%;min-height:110px;resize:vertical;border:1px solid #39ff6a;border-radius:10px;background:rgba(0,0,0,.65);color:#eaffd0;padding:14px;font-size:16px;outline:none}button{margin-top:18px;background:#1ed760;color:#001a08;border:0;border-radius:10px;padding:14px 36px;font-size:18px;font-weight:700;cursor:pointer;box-shadow:0 0 16px rgba(57,255,106,.8)}</style></head><body><canvas id="rain"></canvas><main class="card"><h1>汽水音乐下载</h1><textarea id="url" placeholder="粘贴汽水音乐链接"></textarea><br><button id="paste">粘贴</button> <button id="download">下载歌曲</button> <button id="clear">清空</button></main><script>const c=document.getElementById('rain'),x=c.getContext('2d'),chars=[...'♪♫♩♬♭♮♯𝄞𝄢'];let cols,drops;function resize(){c.width=innerWidth;c.height=innerHeight;cols=Math.floor(c.width/18);drops=Array.from({length:cols},()=>Math.random()*c.height/18)}resize();addEventListener('resize',resize);setInterval(()=>{x.fillStyle='rgba(0,0,0,.08)';x.fillRect(0,0,c.width,c.height);x.font='16px monospace';for(let i=0;i<cols;i++){x.fillStyle=Math.random()>.5?'#b6ff2e':'#39ff6a';x.fillText(chars[Math.floor(Math.random()*chars.length)],i*18,drops[i]*18);if(drops[i]*18>c.height&&Math.random()>.975)drops[i]=0;drops[i]++}},50);document.getElementById('paste').onclick=async()=>{try{document.getElementById('url').value=await navigator.clipboard.readText()}catch(e){alert('粘贴失败，请长按输入框粘贴')}};document.getElementById('clear').onclick=()=>{document.getElementById('url').value=''};document.getElementById('download').onclick=()=>{location.href='/dl/file?url='+encodeURIComponent(document.getElementById('url').value)};</script></body></html>`)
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
      resolve(server);
    })
    server.once('error', reject)
  })
}

module.exports = {
  constructServer,
  serveQishuiApi,
  getModuleDefinitions,
}
