import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

test('declares the current master client renderer and settings dependencies', () => {
  assert.deepEqual(manifest.dsh.client.inject, [
    '@deepseek-ai/dsh-client-connection',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-api-remotes',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-plugin-manager',
  ])
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.engines.dsh, '>=0.2.2-rc.1 <0.4.0-0')
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-system-prompt'], '>=0.2.2-rc.1 <0.4.0-0')
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-scope'], '>=0.2.2-rc.1 <0.4.0-0')
  assert.equal(manifest.version, '0.3.5')
})
