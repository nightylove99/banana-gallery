import assert from 'node:assert/strict'
import test from 'node:test'

import { formatImageSpec, matchAspectRatio, SUPPORTED_ASPECT_RATIOS, SUPPORTED_RESOLUTIONS } from '../src/lib/image-utils.ts'

test('image-utils：几何比例候选包含极端画幅，不改变分辨率档位', () => {
  assert.deepEqual(
    SUPPORTED_ASPECT_RATIOS.map((ratio) => ratio.label),
    ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'],
  )
  assert.deepEqual(SUPPORTED_RESOLUTIONS, ['1K', '1.5K', '2K', '3K', '4K', '8K'])
})

test('image-utils：从真实像素识别四种极端画幅，也允许少量像素偏差', () => {
  for (const [width, height, aspectRatio] of [
    [512, 2048, '1:4'], [2048, 512, '4:1'], [384, 3073, '1:8'], [3073, 384, '8:1'],
  ] as const) {
    assert.equal(matchAspectRatio(width, height), aspectRatio)
    assert.equal(formatImageSpec(width, height), `2K ${aspectRatio}`)
  }
})

test('image-utils：按像素面积区分 4K 和 8K，包括极端画幅', () => {
  assert.equal(formatImageSpec(4096, 4096), '4K 1:1')
  assert.equal(formatImageSpec(11584, 1448), '4K 8:1')
  assert.equal(formatImageSpec(8192, 8192), '8K 1:1')
  assert.equal(formatImageSpec(2896, 23168), '8K 1:8')
})
