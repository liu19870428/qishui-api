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
    res.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name=viewport content="width=device-width,initial-scale=1"><title>汽水音乐下载</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:radial-gradient(circle at center,#062b12,#000 75%);overflow:hidden;color:#fff;padding:20px}#rain{position:fixed;inset:0;z-index:0}.card{position:relative;z-index:1;width:70vw;max-width:340px;background:rgba(5,25,10,.55);backdrop-filter:blur(12px);border:1px solid rgba(173,255,47,.4);border-radius:20px;padding:20px 16px;box-shadow:0 0 40px rgba(173,255,47,.25),0 20px 50px rgba(0,0,0,.6);text-align:center;animation:breathe 2.6s ease-in-out infinite}@keyframes breathe{0%,100%{box-shadow:0 0 25px rgba(173,255,47,.25),0 20px 50px rgba(0,0,0,.6);border-color:rgba(173,255,47,.35)}50%{box-shadow:0 0 60px rgba(173,255,47,.65),0 0 100px rgba(127,255,0,.3);border-color:rgba(220,255,150,.9)}}h1{margin:0 0 8px;font-size:30px;letter-spacing:2px;color:#eaffb0;text-shadow:0 0 6px #fff,0 0 14px #adff2f,0 0 30px #7fff00,0 0 60px rgba(173,255,47,.9),0 0 90px rgba(127,255,0,.6)}.sub{margin:0 0 24px;color:rgba(255,255,255,.65);font-size:14px}textarea{width:100%;border:none;outline:none;border-radius:16px;padding:14px 16px;font-size:16px;resize:vertical;background:rgba(255,255,255,.92);color:#222}button{margin-top:18px;width:100%;border:none;cursor:pointer;border-radius:999px;padding:14px 30px;font-size:18px;font-weight:600;color:#102a00;background:linear-gradient(90deg,#adff2f,#32cd32);box-shadow:0 0 22px rgba(173,255,47,.8),0 10px 24px rgba(173,255,47,.45);text-shadow:0 0 8px rgba(255,255,255,.8)}button:active{transform:scale(.98)}#s{min-height:22px;margin:18px 0 0;color:rgba(255,255,255,.85);font-size:15px;word-break:break-all}</style></head><body><canvas id=rain></canvas><main class="card"><h1>汽水音乐下载</h1><p class="sub">粘贴汽水音乐分享链接，一键下载</p><textarea id=u rows=4 placeholder="粘贴汽水音乐分享链接"></textarea><button id=b>下载</button><p id=s></p></main><script>
b.onclick=()=>{s.textContent='已开始下载，看浏览器下载进度';location.href='/dl/file?url='+encodeURIComponent(u.value)}
</script><script>const cv=document.getElementById('rain'),ctx=cv.getContext('2d');let W,H,cols,drops;function rs(){W=cv.width=innerWidth;H=cv.height=innerHeight;cols=Math.floor(W/12);drops=Array.from({length:cols},()=>({y:Math.random()*H/14,s:0.7+Math.random()*1.3}))}rs();addEventListener('resize',rs);const glyphs='♪♫★✦○◇△●◆☆✧♩♬◎⬡⬢アイウエオカキクケコサシスセソ0123456789ABCDEF<>/|=+*',palette=['#adff2f','#7fff00','#ccff66','#eaffb0','#ffffff','#f0ffb3'];const parts=Array.from({length:70},()=>({x:Math.random()*innerWidth,y:Math.random()*innerHeight,r:1+Math.random()*2.5,s:0.2+Math.random()*0.8,a:Math.random()*6.28}));setInterval(()=>{ctx.fillStyle='rgba(0,12,0,0.06)';ctx.fillRect(0,0,W,H);ctx.font='bold 15px monospace';ctx.shadowColor='#adff2f';ctx.shadowBlur=8;drops.forEach((d,i)=>{ctx.fillStyle=palette[Math.floor(Math.random()*palette.length)];if(i%10===3){ctx.font='bold 16px sans-serif';ctx.fillStyle='#eaffb0';ctx.shadowBlur=14;ctx.fillText('刘',i*12,d.y*14);ctx.fillText('成',i*12,d.y*14+16);ctx.fillText('刚',i*12,d.y*14+32);ctx.font='bold 15px monospace';ctx.shadowBlur=8}else ctx.fillText(glyphs[Math.floor(Math.random()*glyphs.length)],i*12,d.y*14);if(d.y*14>H+40&&Math.random()>0.975)d.y=0;d.y+=d.s});parts.forEach(p=>{p.y-=p.s;p.x+=Math.sin(p.a+=0.02)*0.4;if(p.y<-5){p.y=H+5;p.x=Math.random()*W}ctx.beginPath();ctx.arc(p.x,p.y,p.r,0,6.29);ctx.fillStyle='rgba(220,255,150,0.9)';ctx.shadowColor='#adff2f';ctx.shadowBlur=12;ctx.fill()})},33);</script></body></html>`)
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
