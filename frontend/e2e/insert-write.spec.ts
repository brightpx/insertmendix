import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { connectThroughUi, connection, hasConnection } from './helpers'

/**
 * The one spec that writes to the Mendix database - opt-in, because the
 * direct insert path is a real write:
 *
 *   E2E_ALLOW_WRITE=1 npx playwright test insert-write
 *
 * It inserts a single row through the Direct tab, then deletes exactly that
 * row again through the backend API in a `finally`, so a failing assertion
 * does not leave data behind.
 */

const BACKEND_URL = 'http://localhost:4000'

/**
 * A Mendix id is an unsigned 64-bit value, but SQL Server's `bigint` column is
 * signed: the id the UI reports must be converted before it can be matched.
 */
function toStoredId(id: string): string {
  const value = BigInt(id)
  return (value >= 2n ** 63n ? value - 2n ** 64n : value).toString()
}

/** Deletes one row through the API: connect a session, then run a DELETE. */
async function deleteRowThroughApi(
  request: APIRequestContext,
  entity: string,
  id: string,
): Promise<void> {
  const headers = { 'x-session-id': randomUUID() }
  const connect = await request.post(`${BACKEND_URL}/api/connect`, {
    headers,
    data: {
      dialect: 'sqlserver',
      host: connection.host,
      port: Number(connection.port),
      database: connection.database,
      user: connection.user,
      password: connection.password,
    },
  })
  expect(connect.ok()).toBe(true)
  const body = (await connect.json()) as { entities: { entityName: string; tableName: string }[] }
  const table = body.entities.find((entry) => entry.entityName === entity)?.tableName
  expect(table).toBeDefined()

  // The SQL patch endpoint runs a file's statements after the database name is
  // typed; a DELETE is passed through unchanged and executed.
  const deleted = await request.post(`${BACKEND_URL}/api/sql/patch/run`, {
    headers,
    data: {
      sql: `DELETE FROM [${table}] WHERE [id] = ${toStoredId(id)}`,
      confirmDatabaseName: connection.database,
    },
  })
  expect(deleted.ok()).toBe(true)
}

test('inserts one row directly and deletes it again', async ({ page, request }) => {
  test.skip(!hasConnection, 'Set the SQL Server connection in .env to run the end-to-end tests')
  test.skip(
    process.env.E2E_ALLOW_WRITE !== '1',
    'Set E2E_ALLOW_WRITE=1 to allow the direct-insert write test',
  )

  const entitySelect = await connectThroughUi(page)
  const entity = await entitySelect.inputValue()

  await page.getByRole('button', { name: 'Add row', exact: true }).click()
  await page.getByLabel('System user id').fill('1')
  await page.getByLabel('Confirm database name').fill(connection.database)

  const execute = page.getByRole('button', { name: 'Execute' })
  await expect(execute).toBeEnabled()

  let insertedId: string | undefined
  try {
    await execute.click()
    await expect(page.locator('.insert-result')).toBeVisible()

    const idsText = await page.locator('.result-ids').innerText()
    insertedId = idsText.replace(/^Ids:\s*/, '').split(',')[0]?.trim()
    expect(insertedId !== undefined && /^\d+$/.test(insertedId)).toBe(true)
  } finally {
    if (insertedId !== undefined) {
      await deleteRowThroughApi(request, entity, insertedId)
    }
  }
})
