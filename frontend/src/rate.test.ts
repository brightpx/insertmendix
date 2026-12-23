import { describe, expect, it } from 'vitest'
import { rateText } from './rate'

describe('rateText', () => {
  it('reports units per second from completed work and elapsed time', () => {
    expect(rateText(1000, 4000)).toBe('250 rows/s')
    expect(rateText(1000, 4000, 'id', 'ids')).toBe('250 ids/s')
    expect(rateText(2, 1000)).toBe('2 rows/s')
    expect(rateText(1, 1000)).toBe('1 row/s')
  })

  it('reports sub-second rates and nothing before measurement', () => {
    expect(rateText(1, 5000)).toBe('<1 rows/s')
    expect(rateText(0, 1000)).toBe('')
    expect(rateText(10, 0)).toBe('')
    expect(rateText(Number.NaN, 1000)).toBe('')
  })
})
