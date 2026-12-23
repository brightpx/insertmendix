import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SystemUserPicker } from './SystemUserPicker'

interface UserPage {
  users: { id: string; name: string }[]
  hasMore: boolean
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response
}

function mockUsers(handler: (url: URL) => UserPage) {
  const fetchMock = vi.fn(async (url: string) => jsonResponse(handler(new URL(url, 'http://localhost'))))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('SystemUserPicker', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('loads users lazily on focus and fills the selected user and id', async () => {
    const fetchMock = mockUsers(() => ({
      users: [
        { id: '18295873486195941', name: 'MxAdmin' },
        { id: '18295873486196000', name: 'Somchai' },
      ],
      hasMore: false,
    }))
    const onChange = vi.fn()
    render(<SystemUserPicker value="" onChange={onChange} />)

    const input = screen.getByLabelText('System user id')
    expect(input).toHaveAttribute('role', 'combobox')
    // Nothing is fetched before the field is used.
    expect(fetchMock).not.toHaveBeenCalled()

    fireEvent.focus(input)
    expect(await screen.findByRole('option', { name: /MxAdmin/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Somchai/ })).toBeInTheDocument()

    const firstUrl = new URL(String(fetchMock.mock.calls[0]![0]), 'http://localhost')
    expect(firstUrl.pathname).toBe('/api/system-users')
    expect(firstUrl.searchParams.get('search')).toBe('')
    expect(firstUrl.searchParams.get('limit')).toBe('20')
    expect(firstUrl.searchParams.get('offset')).toBe('0')

    fireEvent.click(screen.getByRole('option', { name: /Somchai/ }))
    expect(onChange).toHaveBeenLastCalledWith('18295873486196000')
    expect(input).toHaveValue('Somchai (18295873486196000)')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('searches lazily as the user types and autocorrects an exact name', async () => {
    const fetchMock = mockUsers((url) =>
      url.searchParams.get('search') === 'somchai'
        ? { users: [{ id: '42', name: 'Somchai' }], hasMore: false }
        : { users: [], hasMore: false },
    )
    const onChange = vi.fn()
    render(<SystemUserPicker value="" onChange={onChange} />)

    const input = screen.getByLabelText('System user id')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'somchai' } })

    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('42'))
    expect(input).toHaveValue('Somchai (42)')
    const searched = fetchMock.mock.calls.some(([url]) => {
      const parsed = new URL(String(url), 'http://localhost')
      return parsed.searchParams.get('search') === 'somchai'
    })
    expect(searched).toBe(true)
  })

  it('loads the next page with Load more', async () => {
    const fetchMock = mockUsers((url) =>
      Number(url.searchParams.get('offset')) === 0
        ? { users: [{ id: '1', name: 'Alice' }], hasMore: true }
        : { users: [{ id: '2', name: 'Bob' }], hasMore: false },
    )
    render(<SystemUserPicker value="" onChange={vi.fn()} />)

    const input = screen.getByLabelText('System user id')
    fireEvent.focus(input)
    expect(await screen.findByRole('option', { name: /Alice/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByRole('option', { name: /Bob/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument()
    const lastUrl = new URL(String(fetchMock.mock.calls.at(-1)![0]), 'http://localhost')
    expect(lastUrl.searchParams.get('offset')).toBe('1')
  })

  it('accepts a numeric id typed directly', () => {
    mockUsers(() => ({ users: [], hasMore: false }))
    const onChange = vi.fn()
    render(<SystemUserPicker value="" onChange={onChange} />)

    fireEvent.change(screen.getByLabelText('System user id'), { target: { value: '95' } })
    expect(onChange).toHaveBeenLastCalledWith('95')
  })
})
