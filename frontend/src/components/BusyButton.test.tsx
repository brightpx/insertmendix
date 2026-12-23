import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { BusyButton } from './BusyButton'

describe('BusyButton', () => {
  it('shows an indeterminate progress bar while busy and hides it after', () => {
    const { rerender } = render(
      <BusyButton busy progressLabel="Work progress">
        Execute
      </BusyButton>,
    )
    expect(screen.getByRole('button', { name: 'Execute' })).toBeDisabled()
    const bar = screen.getByRole('progressbar', { name: 'Work progress' })
    expect(bar).toBeInTheDocument()
    expect(bar).toHaveAttribute('aria-valuenow', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '1')

    rerender(
      <BusyButton busy progress={{ value: 2, max: 4 }} progressLabel="Work progress">
        Execute
      </BusyButton>,
    )
    expect(screen.getByRole('progressbar', { name: 'Work progress' })).toHaveAttribute(
      'aria-valuenow',
      '2',
    )
    expect(screen.getByRole('progressbar', { name: 'Work progress' })).toHaveAttribute(
      'aria-valuemax',
      '4',
    )

    rerender(<BusyButton progressLabel="Work progress">Execute</BusyButton>)
    expect(screen.getByRole('button', { name: 'Execute' })).toBeEnabled()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })
})
