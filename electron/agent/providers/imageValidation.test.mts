import assert from 'node:assert/strict'
import { dropUnsupportedImages, type ChatMessage } from './base.ts'

const bad: ChatMessage[] = [
  { role: 'user', content: '看图', images: [{ dataUrl: 'data:image/png;base64,bm90LWEtcG5n' }] }
]
const dropped = dropUnsupportedImages(bad)
assert.equal(dropped[0]?.images, undefined)
assert.match(dropped[0]?.content ?? '', /图片数据无效/)

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]).toString('base64')
const valid: ChatMessage[] = [
  { role: 'user', content: '看图', images: [{ dataUrl: `data:image/png;base64,${png}` }] }
]
assert.equal(dropUnsupportedImages(valid)[0]?.images?.length, 1)
