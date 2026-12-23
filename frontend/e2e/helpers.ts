import { expect, type Page } from '@playwright/test'

/**
 * Shared steps for the end-to-end specs, which drive the real UI against the
 * SQL Server test database.
 *
 * The connection comes from the git-ignored `.env` at the repository root,
 * loaded into `process.env` by the Playwright config. Credentials are only
 * ever typed into the form: nothing here asserts on them or prints them.
 */
export const connection = {
  host: process.env.host ?? 'localhost',
  port: process.env.port ?? '1433',
  database: process.env.database ?? '',
  user: process.env.username ?? '',
  password: process.env.password ?? '',
}

/** The staging database on the same SQL Server instance. */
export const stagingDatabase = process.env.E2E_STAGING_DATABASE ?? 'insertmendix_staging'

/** Whether `.env` provides what a connection test needs. */
export const hasConnection =
  connection.database !== '' && connection.user !== '' && connection.password !== ''

/**
 * Opens the app, fills the connection form with the `.env` values, connects,
 * and waits until the catalog and the first entity's rows editor are ready.
 * Returns the auto-selected entity's name from the sidebar's table list.
 */
export async function connectThroughUi(page: Page): Promise<string> {
  await page.goto('/')
  // A fresh page keeps the connection popup closed; the sidebar opens it.
  await page.getByRole('button', { name: '+ Add connection', exact: true }).click()
  await page.getByLabel('Dialect', { exact: true }).selectOption('sqlserver')
  await page.getByLabel('Host', { exact: true }).fill(connection.host)
  await page.getByLabel('Port', { exact: true }).fill(connection.port)
  await page.getByLabel('Database', { exact: true }).fill(connection.database)
  await page.getByLabel('User', { exact: true }).fill(connection.user)
  await page.getByLabel('Password', { exact: true }).fill(connection.password)
  await page.getByRole('button', { name: 'Connect', exact: true }).click()

  // The sidebar table list appears after the backend opened the database, and
  // the rows editor after the auto-selected entity's detail is loaded.
  const selectedTable = page.locator('.table-list button.is-selected')
  await expect(selectedTable).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add row', exact: true })).toBeVisible()
  return (await selectedTable.getAttribute('data-entity')) ?? ''
}

/**
 * Adds `count` empty rows and fills one cell of the first row with a value its
 * input accepts. Returns the attribute name of the edited cell.
 */
export async function addRowsAndEditCell(page: Page, count: number): Promise<string> {
  const addRow = page.getByRole('button', { name: 'Add row', exact: true })
  for (let index = 0; index < count; index += 1) {
    await addRow.click()
  }
  const rows = page.locator('table.rows-table tbody tr')
  await expect(rows).toHaveCount(count)

  const cell = rows.first().locator('input:not([disabled]), select:not([disabled])').first()
  await expect(cell).toBeVisible()
  const label = (await cell.getAttribute('aria-label')) ?? ''

  if ((await cell.evaluate((element) => element.tagName)) === 'SELECT') {
    const values = await cell
      .locator('option')
      .evaluateAll((options) =>
        options.map((option) => (option as HTMLOptionElement).value).filter((value) => value !== ''),
      )
    await cell.selectOption(values[0] ?? '')
  } else {
    const type = await cell.getAttribute('type')
    await cell.fill(type === 'number' ? '1' : type === 'date' ? '2024-01-01' : 'E2E')
  }

  return label.replace(/ row \d+$/, '')
}
