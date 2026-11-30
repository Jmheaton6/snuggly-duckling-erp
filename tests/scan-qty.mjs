// A USB scanner scanning label after label: each scan opens the quantity window, and the next
// scan lands in its quantity box. Expect: same label twice → qty 2 on one line; a different label →
// a second line. Read-only (nothing is charged). Usage: node tests/scan-qty.mjs [url]
import { chromium } from 'playwright'
process.loadEnvFile('.env.local')
const URL = process.argv[2] ?? 'http://localhost:4173/'
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {})
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
await page.goto(URL)
await page.getByLabel('Email').fill('manager@snugglyduckling.example')
await page.getByLabel('Password').fill(process.env.DEMO_PASSWORD)
await page.getByRole('button', { name: 'Sign in' }).click()
await page.waitForTimeout(2500)
await page.goto(URL + '#/pos'); await page.waitForTimeout(2500)
// The scanner "types" fast into whatever has focus, then presses Enter.
const scanner = async (code) => { await page.keyboard.type(code, { delay: 2 }); await page.keyboard.press('Enter'); await page.waitForTimeout(400) }
await page.locator('[data-scan-input]').focus()
await scanner('850010001067')   // Cola → window opens with 1
await scanner('850010001067')   // Cola again, typed into the quantity box → confirm 1, new scan opens
await page.keyboard.press('Enter'); await page.waitForTimeout(300)   // confirm the second 1
const subtotal = async () => (await page.locator('main').innerText()).match(/Subtotal\s*\$([\d.,]+)/)?.[1]
const lines = async () => page.getByText('Line discount').count()
console.log('after Cola, Cola:', await lines(), 'line(s), subtotal $' + await subtotal(), '(expect 1 line, $2.58)')
await page.locator('[data-scan-input]').focus()
await scanner('850010001012')   // Kettle Chips
await page.keyboard.press('Enter'); await page.waitForTimeout(300)
console.log('after Kettle Chips:', await lines(), 'line(s), subtotal $' + await subtotal(), '(expect 2 lines, $6.07)')
const pass = (await lines()) === 2 && (await subtotal()) === '6.07'
console.log(pass ? 'PASS' : 'FAIL', errors.length ? errors : 'no page errors')
await browser.close()
if (!pass) process.exit(1)
