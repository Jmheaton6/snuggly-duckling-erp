// Screenshots one page (and optionally its first row's drawer) as the manager, for the Demo Guide.
// Read-only. Usage: node tests/tab-shots.mjs <route> <out-prefix> [url] [button to click for an extra shot]
import { chromium } from 'playwright'
process.loadEnvFile('.env.local')
const [route = '/purchasing', out = 'tests/shots/tab', URL = 'https://jmheaton6.github.io/snuggly-duckling-erp/', extra] = process.argv.slice(2)
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {})
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
await page.goto(URL)
await page.getByLabel('Email').fill('manager@snugglyduckling.example')
await page.getByLabel('Password').fill(process.env.DEMO_PASSWORD)
await page.getByRole('button', { name: 'Sign in' }).click()
await page.waitForTimeout(2500)
await page.goto(URL + '#' + route)
await page.waitForTimeout(2500)
await page.screenshot({ path: `${out}-page.png` })
const row = page.locator('main tbody tr').first()
if (await row.count()) {
  await row.click(); await page.waitForTimeout(1200)
  await page.screenshot({ path: `${out}-drawer.png` })
}
if (extra) {
  await page.keyboard.press('Escape'); await page.waitForTimeout(500)
  await page.getByRole('button', { name: extra }).click(); await page.waitForTimeout(1200)
  await page.screenshot({ path: `${out}-extra.png`, fullPage: true })
}
console.log(errors.length ? errors.join('\n') : 'no page errors')
await browser.close()
