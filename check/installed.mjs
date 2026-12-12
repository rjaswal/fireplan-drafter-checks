// Checks a release and an installed copy of the app. It runs on Windows runners of the public
// checks repo (see ../.github/workflows/check.yml); scripts/release.sh copies this folder there.
//
//   node check/installed.mjs assets <folder> <version>
//       The folder holds the installer, its blockmap and a latest.yml that describes them.
//   node check/installed.mjs install <Setup.exe>
//       Runs the installer without questions and waits for the app to be in place.
//   node check/installed.mjs expect <version>
//       Starts the app and checks the version on its start screen.
//   node check/installed.mjs work <fixtures folder>
//       Imports a CAD PDF and a scanned PDF, then opens a project and exports it.
//   node check/installed.mjs update <version> <newer> [folder]
//       Waits for the installed app to download <newer>, presses "Restart to update" and
//       checks that the app comes back by itself as <newer>. With a folder, the release in it
//       is served to the app as its update feed, for a release that is not published yet;
//       without one the app looks where it always does, in the downloads repo on GitHub.
//
// FPD_EXE points `expect` and `work` at another copy, for example the Mac build in dist/.

import { _electron as electron } from 'playwright-core'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// A one-click installer for one user puts the app here, named after package.json's `name`.
const INSTALLED = path.join(
  process.env.LOCALAPPDATA ?? '',
  'Programs',
  'fireplan-drafter',
  'FirePlan Drafter.exe'
)
const EXE = process.env.FPD_EXE ?? INSTALLED
const PROCESS = 'FirePlan Drafter.exe'
const DOWNLOAD_MS = 5 * 60_000
const INSTALL_MS = 3 * 60_000
const STEP_MS = 60_000

async function waitFor(what, ms, check, every = 1000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(every)
  }
  throw new Error(`Timed out waiting for ${what}.`)
}

/** The installed app's version as three numbers; Windows reports a fourth, always 0. */
function installedVersion() {
  if (!existsSync(INSTALLED)) return ''
  // The path goes over as data, so a quote in a user name cannot end the command.
  const command = '(Get-Item -LiteralPath $env:FPD_APP).VersionInfo.ProductVersion'
  const version = execFileSync('powershell', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    env: { ...process.env, FPD_APP: INSTALLED }
  })
  return version.trim().split('.').slice(0, 3).join('.')
}

function appRunning() {
  const list = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${PROCESS}`, '/NH'], {
    encoding: 'utf8'
  })
  return list.includes(PROCESS)
}

function stopApp() {
  try {
    execFileSync('taskkill', ['/IM', PROCESS, '/F', '/T'], { stdio: 'ignore' })
  } catch {
    // Not running.
  }
}

async function assets(folder, version) {
  const setup = `FirePlan-Drafter-Setup-${version}.exe`
  for (const name of [setup, `${setup}.blockmap`, 'latest.yml']) {
    if (!existsSync(path.join(folder, name))) throw new Error(`The release has no ${name}.`)
  }
  const described = await readFile(path.join(folder, 'latest.yml'), 'utf8')
  const field = (name) => described.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1].trim()
  if (field('version') !== version || field('path') !== setup) {
    throw new Error(`latest.yml describes ${field('path')} ${field('version')}, not ${setup}.`)
  }
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(path.join(folder, setup))) hash.update(chunk)
  if (hash.digest('base64') !== field('sha512')) {
    throw new Error('latest.yml does not match the installer beside it.')
  }
  console.log(`Release ${version}: installer, blockmap and latest.yml agree.`)
}

async function install(setup) {
  if (!existsSync(setup)) throw new Error(`No installer at ${setup}.`)
  execFileSync(path.resolve(setup), ['/S'], { stdio: 'inherit' })
  await waitFor('the installed app', INSTALL_MS, () => existsSync(INSTALLED))
  console.log(`Installed ${installedVersion()} at ${INSTALLED}`)
}

/** The end of the app's own log, which says why an update did not arrive. */
async function printLog(app) {
  try {
    const folders = await app.evaluate(({ app }) => [
      app.getPath('logs'),
      `${app.getPath('userData')}/logs`
    ])
    for (const folder of folders) {
      const file = path.join(folder, 'main.log')
      if (!existsSync(file)) continue
      const lines = (await readFile(file, 'utf8')).split('\n')
      console.error(`--- ${file}\n${lines.slice(-60).join('\n')}`)
      return
    }
    console.error(`No log in ${folders.join(' or ')}.`)
  } catch (error) {
    console.error(`The log could not be read: ${error.message}`)
  }
}

/** Resolves once menu commands sent to the app will be acted on. */
async function ready(app, page) {
  await page.getByRole('button', { name: /Open project/ }).waitFor()
  await page.locator('html[data-menu-ready]').waitFor({ state: 'attached' })
  await waitFor('the window', STEP_MS, () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()))
  )
}

/**
 * Runs `use` in a fresh copy of the app with its own profile folder and its file pickers
 * answered: Open gives `open`, Save gives `save`, and "unsaved changes" gets Don't Save.
 */
async function withApp({ open = '', save = '' }, use) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'fireplan-check-'))
  let app
  try {
    app = await electron.launch({
      executablePath: EXE,
      args: [`--user-data-dir=${profile}`],
      timeout: STEP_MS
    })
    const page = await app.firstWindow()
    page.setDefaultTimeout(STEP_MS)
    await app.evaluate(
      ({ dialog }, files) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [files.open] })
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: files.save })
        dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
      },
      { open, save }
    )
    await ready(app, page)
    return await use(app, page)
  } catch (error) {
    if (app) await printLog(app)
    throw error
  } finally {
    // After "Restart to update" the app has already gone.
    await app?.close().catch(() => {})
    await rm(profile, { recursive: true, force: true }).catch(() => {})
  }
}

function sendMenu(app, id) {
  return app.evaluate(({ BrowserWindow }, channel) => {
    const win = BrowserWindow.getAllWindows().find((candidate) => candidate.isVisible())
    win?.webContents.send(channel)
  }, `menu:${id}`)
}

async function startScreenVersion(page, version) {
  const text = (await page.locator('.start-screen-build').textContent()) ?? ''
  if (!text.includes(`Version ${version},`)) {
    throw new Error(`The app says "${text}", expected ${version}.`)
  }
  console.log(`Started: ${text}`)
}

function expectVersion(version) {
  return withApp({}, (_app, page) => startScreenVersion(page, version))
}

/** Help > Check for Updates. */
function checkForUpdates(app) {
  return app.evaluate(({ Menu }) => {
    const find = (items) => {
      for (const item of items) {
        if (item.label === 'Check for Updates') return item
        const inside = item.submenu ? find(item.submenu.items) : undefined
        if (inside) return inside
      }
      return undefined
    }
    find(Menu.getApplicationMenu()?.items ?? [])?.click()
  })
}

/** Serves the files of `folder` by name on this computer only. */
function serve(folder) {
  const server = createServer((request, response) => {
    const name = path.basename(decodeURIComponent(new URL(request.url, 'http://feed').pathname))
    const file = path.join(folder, name)
    if (!existsSync(file)) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-length': statSync(file).size })
    if (request.method === 'HEAD') response.end()
    else createReadStream(file).pipe(response)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}/`,
        close: () => {
          server.closeAllConnections()
          server.close()
        }
      })
    )
  })
}

/** The installed app downloads `newer`, and its button restarts it into that version. */
async function restartIntoUpdate(version, newer) {
  await withApp({}, async (app, page) => {
    await startScreenVersion(page, version)
    const button = page.getByRole('button', { name: 'Restart to update' })
    // The app looks once when it starts; ask again the way a person would.
    await waitFor(
      `version ${newer} to be downloaded`,
      DOWNLOAD_MS,
      async () => {
        if (await button.isVisible()) return true
        await checkForUpdates(app)
        return false
      },
      20_000
    )
    console.log(`Offered: ${await page.locator('.update-banner-text').textContent()}`)
    // The button itself must end the app. Closing the app from here would install the update
    // as well, and a button that does nothing would go unnoticed.
    let gone = false
    app.once('close', () => (gone = true))
    await button.click({ noWaitAfter: true }).catch(() => {})
    await waitFor('the app to quit for the update', STEP_MS, () => gone)
  })
  await waitFor(`version ${newer} to be installed`, INSTALL_MS, () => installedVersion() === newer)
  await waitFor('the updated app to start by itself', STEP_MS, appRunning)
}

async function update(version, newer, folder) {
  if (folder === undefined) {
    await restartIntoUpdate(version, newer)
  } else {
    const feed = await serve(path.resolve(folder))
    // Where the installed app looks for updates: here instead of the downloads repo.
    await writeFile(
      path.join(path.dirname(INSTALLED), 'resources', 'app-update.yml'),
      `provider: generic\nurl: ${feed.url}\nupdaterCacheDirName: fireplan-drafter-updater\n`
    )
    try {
      await restartIntoUpdate(version, newer)
    } finally {
      feed.close()
    }
  }
  // Stop the copy the installer started, so the one started here is the only one.
  stopApp()
  await sleep(2000)
  await expectVersion(newer)
  console.log(`Updated ${version} to ${newer}.`)
}

/** New from PDF with every page, saved; returns the saved project. */
async function importPdf(pdf, save) {
  return withApp({ open: pdf, save }, async (app, page) => {
    await sendMenu(app, 'new')
    await page.getByRole('checkbox', { name: 'Include page 1' }).waitFor()
    await page.getByRole('button', { name: 'Create floors' }).click()
    await page.locator('.canvas').waitFor()
    await sendMenu(app, 'save')
    await waitFor(`${path.basename(save)}`, STEP_MS, () => existsSync(save))
    return JSON.parse(await readFile(save, 'utf8'))
  })
}

/** Opens the project, exports it and returns the text of each exported page. */
async function exportProject(project, save) {
  await withApp({ open: project, save }, async (app, page) => {
    await sendMenu(app, 'open')
    await page.locator('.canvas').waitFor()
    await sendMenu(app, 'export')
    await waitFor('the exported PDF', STEP_MS, () => existsSync(save))
  })
  const pdf = await getDocument({ data: new Uint8Array(await readFile(save)) }).promise
  const pages = []
  for (let number = 1; number <= pdf.numPages; number++) {
    const content = await (await pdf.getPage(number)).getTextContent()
    pages.push(content.items.map((item) => item.str ?? '').join(' '))
  }
  await pdf.destroy()
  return pages
}

async function work(fixtures) {
  const out = await mkdtemp(path.join(os.tmpdir(), 'fireplan-work-'))
  const fixture = (name) => path.resolve(fixtures, name)

  const cad = await importPdf(fixture('vector-walls.pdf'), path.join(out, 'cad.fpdraft'))
  const drawn = cad.floors.reduce((sum, floor) => sum + floor.entities.length, 0)
  if (cad.floors.length === 0 || drawn === 0) {
    throw new Error('The CAD PDF came in with nothing drawn.')
  }
  console.log(`CAD PDF: ${cad.floors.length} floors, ${drawn} things drawn.`)

  const scan = await importPdf(fixture('scan.pdf'), path.join(out, 'scan.fpdraft'))
  if (scan.floors.length !== 1 || scan.floors[0].imagePng === '') {
    throw new Error('The scanned PDF came in without its page.')
  }
  console.log('Scanned PDF: 1 floor with its page.')

  // simple.fpdraft: two floors of 123 Example Street.
  const pages = await exportProject(fixture('simple.fpdraft'), path.join(out, 'export.pdf'))
  const floors = ['Level 1 Floor Plan', 'Level 2 Floor Plan']
  const complete = floors.every((name, index) =>
    ['123 Example Street', 'Fire Safety Plan', name].every((text) => pages[index]?.includes(text))
  )
  if (pages.length !== floors.length || !complete) {
    throw new Error(`The export is not the project's two sheets: ${JSON.stringify(pages)}`)
  }
  console.log(`Export: ${pages.length} sheets with their titles.`)
  await rm(out, { recursive: true, force: true })
}

// How many arguments each mode takes, as [fewest, most].
const MODES = {
  assets: { args: [2, 2], run: assets },
  install: { args: [1, 1], run: install },
  expect: { args: [1, 1], run: expectVersion },
  work: { args: [1, 1], run: work },
  update: { args: [2, 3], run: update }
}

const [mode, ...args] = process.argv.slice(2)
try {
  const [fewest, most] = MODES[mode]?.args ?? [1, 0]
  if (args.length < fewest || args.length > most) {
    throw new Error('Usage: see the top of check/installed.mjs.')
  }
  await MODES[mode].run(...args)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
