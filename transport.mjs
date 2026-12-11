import { spawn } from 'node:child_process'

export async function post (url, headers, body, signal) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  if (!proxy) {
    const result = await fetch(url, { method: 'POST', headers, body, signal, redirect: 'error' })
    return { status: result.status, text: await result.text() }
  }
  // Keep headers and payload out of process arguments.
  const config = [
    'url = ' + JSON.stringify(url),
    'proxy = ' + JSON.stringify(proxy),
    ...Object.entries(headers).map(([key, value]) => 'header = ' + JSON.stringify(key + ': ' + value)),
    'data-binary = ' + JSON.stringify(body)
  ].join('\n')
  return new Promise((resolve, reject) => {
    const curl = spawn('curl.exe', ['-q', '--config', '-', '--silent', '--proto', '=https',
      '--max-time', '30', '--write-out', '\n%{http_code}'], { signal, windowsHide: true })
    let output = ''
    curl.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
    curl.stderr.resume()
    curl.stdin.on('error', () => {})
    curl.once('error', reject)
    curl.once('close', code => {
      if (code !== 0) return reject(new Error('Codex 网络请求失败，请检查代理。'))
      resolve({ status: Number(output.slice(-3)), text: output.slice(0, -4) })
    })
    curl.stdin.end(config + '\n')
  })
}