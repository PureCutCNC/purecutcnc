/**
 * Copyright 2026 Franja (Frank) Povazanj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { build } from 'esbuild'
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'

const name = process.argv[2]
if (!['chrome', 'safari'].includes(name)) throw Error('Specify chrome or safari')
const check = process.argv.includes('--check')
const dir = 'work/p2/results/' + name + (check ? '-check' : '')
mkdirSync(dir, { recursive: true })
const bundle = await build({ entryPoints: ['scripts/proto-1459/bench.ts'], bundle: true, write: false })
const base = '/' + randomUUID() + '/'
let load = 0
let browser
const server = createServer(async (req, res) => {
  const path = req.url.split('?')[0]
  const key = path.slice(base.length)
  if (path.startsWith(base)) {
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'GET') {
      if (!key) {
        load = Number(new URL(req.url, url).searchParams.get('load'))
        res.setHeader('Content-Type', 'text/html')
        return res.end('<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>P2 #1459</title><body>Running the P2 GPU benchmark…<script src="bench.js"></script>')
      }
      if (key === 'bench.js') {
        res.setHeader('Content-Type', 'application/javascript')
        return res.end(bundle.outputFiles[0].contents)
      }
      if (/^(control|guitar)\.(json|bin)$/.test(key)) return res.end(readFileSync('work/p2/' + key))
    }
    if (req.method === 'POST' && /^[a-z-]+$/.test(key) && req.headers.origin === url.origin) {
      let raw = ''
      for await (const chunk of req) raw += chunk
      if (key.endsWith('-png')) {
        writeFileSync(dir + '/' + key.slice(0, -4) + '.png', Buffer.from(JSON.parse(raw), 'base64'))
      } else {
        writeFileSync(dir + '/' + load + '-' + key + '.json', raw)
        console.log(load, key, raw.slice(0, 270))
      }
      res.end('ok')
      if (key === 'error' || key === 'done') {
        process.exitCode = key === 'error' ? 1 : 0
        server.close()
        await browser?.close()
        clearTimeout(timeout)
      }
      return
    }
  }
  res.writeHead(404).end()
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const url = new URL('http://127.0.0.1:' + server.address().port + base + (check ? '?check' : ''))
const timeout = setTimeout(() => { console.error('Timeout'); process.exit(1) }, 30 * 60_000)
if (name === 'chrome') {
  browser = await chromium.launch({ channel: 'chrome', headless: false })
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  page.on('console', msg => console.log(msg.text().slice(0, 300)))
  page.on('pageerror', console.error)
  await page.goto(url.href)
} else {
  execFileSync('open', ['-a', 'Safari', url.href])
}
