// 用本机 Electron 加载 Windows 产物 asar 内的页面，验证渲染层与静态资源。
// 说明：macOS 上不能运行 win32 exe，但 asar 内的前端业务代码是平台无关的，
// 因此这一步能真实覆盖「页面能否渲染、图标能否加载」，是交叉打包时最接近启动的验证。
const { app, BrowserWindow } = require('electron')
const path = require('node:path')
const fs = require('node:fs')

const asar = path.resolve(__dirname, '..', 'release', 'win-unpacked', 'resources', 'app.asar')
const page = path.join(asar, 'dist', 'index.html')
const preload = path.join(asar, 'dist-electron', 'preload.js')

if (!fs.existsSync(page)) {
  console.log('WIN_RENDER_CHECK_ERROR=missing page: ' + page)
  process.exit(1)
}

app.disableHardwareAcceleration()
app.commandLine.appendSwitch('no-sandbox')
app.commandLine.appendSwitch('disable-gpu')

const timer = setTimeout(() => {
  console.log('WIN_RENDER_CHECK_ERROR=timeout')
  app.exit(2)
}, 30000)

app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 700,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false }
  })
  win.webContents.on('did-finish-load', async () => {
    try {
      const result = await win.webContents.executeJavaScript(`(async () => {
        const load = (src) => new Promise((resolve) => {
          const i = new Image()
          i.onload = () => resolve({ ok: true, w: i.naturalWidth, h: i.naturalHeight })
          i.onerror = () => resolve({ ok: false })
          i.src = src
        })
        const icon = await load('./app-icon.png')
        await new Promise((r) => setTimeout(r, 1500))
        const brand = document.querySelector('.brand-img')
        const root = document.querySelector('#root')
        return {
          href: location.href,
          icon,
          brandRendered: !!brand,
          brandOk: !!brand && brand.complete && brand.naturalWidth > 0,
          reactRendered: !!root && root.children.length > 0,
          platform: window.api && window.api.app ? window.api.app.platform : null
        }
      })()`)
      console.log('WIN_RENDER_CHECK=' + JSON.stringify(result))
      clearTimeout(timer)
      const pass = result.icon.ok && result.brandOk && result.reactRendered
      app.exit(pass ? 0 : 1)
    } catch (e) {
      console.log('WIN_RENDER_CHECK_ERROR=' + ((e && e.message) || String(e)))
      clearTimeout(timer)
      app.exit(1)
    }
  })
  win.loadFile(page)
})
