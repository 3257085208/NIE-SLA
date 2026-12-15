// Theme package downloader for the NodeGet NIE-SLA theme distribution page.
// It lives in its own file because every deployment serves theme HTML under
// `script-src 'self'`: an inline <script> block would be dropped by that
// policy, and relaxing the CSP with 'unsafe-inline' is not an acceptable
// trade. Keep the behaviour identical to the former inline block.

const log = document.querySelector('#log')
const button = document.querySelector('#download')
const encoder = new TextEncoder()

function write(msg) { log.textContent = msg }
function u16(n) { return [n & 255, (n >>> 8) & 255] }
function u32(n) { return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255] }

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (const b of bytes) c = crcTable[(c ^ b) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function zipStore(files) {
  const chunks = []
  const central = []
  let offset = 0
  for (const file of files) {
    const name = encoder.encode(file.name.replace(/^\/+/, ''))
    const data = file.data
    const crc = crc32(data)
    const local = new Uint8Array([
      ...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
      ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0),
    ])
    chunks.push(local, name, data)
    central.push({ name, crc, size: data.length, offset })
    offset += local.length + name.length + data.length
  }

  const cdStart = offset
  for (const file of central) {
    const head = new Uint8Array([
      ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
      ...u32(file.crc), ...u32(file.size), ...u32(file.size), ...u16(file.name.length), ...u16(0), ...u16(0),
      ...u16(0), ...u16(0), ...u32(0), ...u32(file.offset),
    ])
    chunks.push(head, file.name)
    offset += head.length + file.name.length
  }
  const cdSize = offset - cdStart
  chunks.push(new Uint8Array([
    ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(central.length), ...u16(central.length),
    ...u32(cdSize), ...u32(cdStart), ...u16(0),
  ]))
  return new Blob(chunks, { type: 'application/zip' })
}

async function readFileList() {
  const res = await fetch('./nodeget-theme-files.json', { cache: 'no-store' })
  if (!res.ok) throw new Error('nodeget-theme-files.json 加载失败：' + res.status)
  const json = await res.json()
  const files = Array.isArray(json) ? json : Array.isArray(json.files) ? json.files : []
  return files.map(item => typeof item === 'string' ? item : item.path || item.name).filter(Boolean)
}

async function downloadTheme() {
  button.disabled = true
  try {
    write('读取文件列表...')
    const names = await readFileList()
    const files = []
    for (let i = 0; i < names.length; i++) {
      const name = names[i].replace(/^\/+/, '')
      write(`下载 ${i + 1}/${names.length}: ${name}`)
      const res = await fetch('./' + name, { cache: 'no-store' })
      if (!res.ok) throw new Error(`${name} 加载失败：${res.status}`)
      files.push({ name, data: new Uint8Array(await res.arrayBuffer()) })
    }
    write('正在打包 zip...')
    const blob = zipStore(files)
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'nodeget-theme.zip'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 3000)
    write(`完成：${files.length} 个文件`)
  } catch (error) {
    write(error instanceof Error ? error.message : String(error))
  } finally {
    button.disabled = false
  }
}

button.addEventListener('click', downloadTheme)
