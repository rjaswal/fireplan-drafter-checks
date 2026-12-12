// Checks an installed copy of the app. It runs on a Windows runner of the public releases repo
// (see ../.github/workflows/check.yml); scripts/release.sh copies this folder there.
//
//   node check/installed.mjs install <Setup.exe>
//       Runs the installer without questions and waits for the app to be in place.
//   node check/installed.mjs expect <version> [--update-to <newer>]
//       Starts the app and checks the version on its start screen. With --update-to it then
//       waits for the app to download that release, restarts it into the update and checks the
//       version again.
//   node check/installed.mjs work <fixtures folder>
//       Imports a CAD PDF and a scanned PDF, then opens a project and exports it.
//
// FPD_EXE points `expect` and `work` at another copy, for example the Mac build in dist/.

import { _electron as electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
const DOWNLOAD_MS = 5 * 60_000
const INSTALL_MS = 3 * 60_000
const STEP_MS = 60_000

function fail(message) {
  console.error(message)
  process.exit(1)
}

async function waitFor(what, ms, check, every = 1000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(every)
  }
  fail(`Timed out waiting for ${what}.`)
}

function installedVersion() {
  if (!existsSync(INSTALLED)) return ''
  const command = `(Get-Item '${INSTALLED}').VersionInfo.ProductVersion`
  return execFileSync('powershell', ['-NoProfile', '-Command', command], {
    encoding: 'utf8'
  }).trim()
}

function stopApp() {
  try {
    execFileSync('taskkill', ['/IM', 'FirePlan Drafter.exe', '/F', '/T'], { stdio: 'ignore' })
  } catch {
    // Not running.
  }
}

async function install(setup) {
  if (!existsSync(setup)) fail(`No installer at ${setup}.`)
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

/**
 * Runs `use` in a fresh copy of the app with its own profile folder and its file pickers
 * answered: Open gives `open`, Save gives `save`, and "unsaved changes" gets Don't Save.
 */
async function withApp({ open = '', save = '' }, use) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'fireplan-check-'))
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`],
    timeout: STEP_MS
  })
  try {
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
    // A menu command sent before the page listens and the window shows is lost.
    await page.getByRole('button', { name: /Open project/ }).waitFor()
    await page.locator('html[data-menu-ready]').waitFor({ state: 'attached' })
    await waitFor('the window', STEP_MS, () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()))
    )
    return await use(app, page)
  } catch (error) {
    await printLog(app)
    throw error
  } finally {
    // After "Restart to update" the app has already gone.
    await app.close().catch(() => {})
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
  if (!text.includes(`Version ${version},`)) fail(`The app says "${text}", expected ${version}.`)
  console.log(`Started: ${text}`)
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

async function expectVersion(version, newer) {
  await withApp({}, async (app, page) => {
    await startScreenVersion(page, version)
    if (newer === undefined) return
    const button = page.getByRole('button', { name: 'Restart to update' })
    // The app looks once when it starts, and just after a release GitHub can still name the
    // one before it. Ask again the way a person would.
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
    // The app quits here, so the click may never get its answer.
    await button.click({ noWaitAfter: true }).catch(() => {})
  })
  if (newer === undefined) return
  await waitFor(`version ${newer} to be installed`, INSTALL_MS, () =>
    installedVersion().startsWith(newer)
  )
  // The installer starts the app again by itself; stop that copy so ours is the only one.
  await sleep(5000)
  stopApp()
  await withApp({}, (_app, page) => startScreenVersion(page, newer))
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

async function exportProject(project, save) {
  await withApp({ open: project, save }, async (app, page) => {
    await sendMenu(app, 'open')
    await page.locator('.canvas').waitFor()
    await sendMenu(app, 'export')
    await waitFor('the exported PDF', STEP_MS, () => existsSync(save))
  })
  return readFile(save)
}

async function work(fixtures) {
  const out = await mkdtemp(path.join(os.tmpdir(), 'fireplan-work-'))
  const fixture = (name) => path.resolve(fixtures, name)

  const cad = await importPdf(fixture('vector-walls.pdf'), path.join(out, 'cad.fpdraft'))
  const drawn = cad.floors.reduce((sum, floor) => sum + floor.entities.length, 0)
  if (cad.floors.length === 0 || drawn === 0) fail('The CAD PDF came in with nothing drawn.')
  console.log(`CAD PDF: ${cad.floors.length} floors, ${drawn} things drawn.`)

  const scan = await importPdf(fixture('scan.pdf'), path.join(out, 'scan.fpdraft'))
  if (scan.floors.length !== 1 || scan.floors[0].imagePng === '') {
    fail('The scanned PDF came in without its page.')
  }
  console.log('Scanned PDF: 1 floor with its page.')

  const pdf = await exportProject(fixture('simple.fpdraft'), path.join(out, 'export.pdf'))
  if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-' || pdf.length < 2000) {
    fail('The export is not a PDF.')
  }
  console.log(`Export: a PDF of ${pdf.length} bytes.`)
  await rm(out, { recursive: true, force: true })
}

const [mode, value, flag, newer] = process.argv.slice(2)
if (mode === 'install' && value) await install(value)
else if (mode === 'expect' && value && (flag === undefined || (flag === '--update-to' && newer)))
  await expectVersion(value, newer)
else if (mode === 'work' && value) await work(value)
else
  fail(
    'Usage: installed.mjs install <Setup.exe> | expect <version> [--update-to <newer>] | work <fixtures>'
  )
