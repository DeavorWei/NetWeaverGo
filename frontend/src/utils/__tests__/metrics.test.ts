import { describe, expect, it } from 'vitest'
import { metricLabel, parseMetrics } from '../metrics'

describe('parseMetrics', () => {
  it.each([undefined, null, '', 'invalid', 'null', '42', '"text"', '{}', '{"counters":{},"labels":{}}'])('returns null for empty or invalid input: %s', (raw) => {
    expect(parseMetrics(raw)).toBeNull()
  })

  it('parses counters and labels', () => {
    expect(parseMetrics('{"counters":{"cache.hit":3},"labels":{"device.handler":2}}')).toEqual({
      counters: { 'cache.hit': 3 },
      labels: { 'device.handler': 2 },
    })
  })

  it('converts numeric strings and drops non-finite values', () => {
    expect(parseMetrics('{"counters":{"hit":"12","miss":0,"bad":"oops","infinite":"Infinity"},"labels":{"count":"2.5"}}')).toEqual({
      counters: { hit: 12, miss: 0 },
      labels: { count: 2.5 },
    })
  })

  it('handles a missing map and maps with no usable numbers', () => {
    expect(parseMetrics('{"labels":{"count":1}}')).toEqual({ counters: {}, labels: { count: 1 } })
    expect(parseMetrics('{"counters":{"bad":"oops"},"labels":false}')).toBeNull()
  })
})

describe('metricLabel', () => {
  it('translates known keys', () => {
    expect(metricLabel('cache.hit')).toBe('命令缓存命中')
    expect(metricLabel('device.handler')).toBe('设备形态处理器命中')
  })

  it('falls back to the original key', () => {
    expect(metricLabel('new.metric')).toBe('new.metric')
    expect(metricLabel('')).toBe('')
  })
})
