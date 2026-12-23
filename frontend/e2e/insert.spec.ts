import { expect, test } from '@playwright/test'
import {
  addRowsAndEditCell,
  connectThroughUi,
  connection,
  hasConnection,
  stagingDatabase,
} from './helpers'

/**
 * End-to-end coverage of the read-only flows against the real backend and the
 * SQL Server test database: connecting, editing rows, the direct insert's SQL
 * preview and confirmation gate, and staging + script generation.
 *
 * Nothing here writes to the Mendix database: Execute is only ever asserted
 * on, never clicked. Staging writes go to the separate staging database.
 */
test.describe('insert flows', () => {
  test('connects through the UI and previews a direct insert', async ({ page }) => {
    test.skip(!hasConnection, 'Set the SQL Server connection in .env to run the end-to-end tests')

    await connectThroughUi(page)
    await addRowsAndEditCell(page, 2)

    // The preview is advisory and debounced (150 ms), then fetched from the
    // backend, so it appears a moment after the second row.
    const preview = page.locator('pre.sql-preview')
    await expect(preview).toBeVisible()
    await expect(preview).toContainText('INSERT INTO')

    await page.getByLabel('System user id').fill('1')
    const execute = page.getByRole('button', { name: 'Execute' })
    const confirm = page.getByLabel('Confirm database name')
    await expect(execute).toBeDisabled()

    await confirm.fill(connection.database.slice(0, -1))
    await expect(execute).toBeDisabled()

    await confirm.fill(connection.database)
    await expect(execute).toBeEnabled()
    // Execute is deliberately never clicked: the direct path must not write.
  })

  test('stages rows and shows the mxcli import script', async ({ page }) => {
    test.skip(!hasConnection, 'Set the SQL Server connection in .env to run the end-to-end tests')

    const entitySelect = await connectThroughUi(page)
    const entity = await entitySelect.inputValue()
    const attribute = await addRowsAndEditCell(page, 2)

    await page.getByRole('tab', { name: 'mxcli' }).click()
    await page.getByLabel('Staging Dialect').selectOption('sqlserver')
    await page.getByLabel('Staging Host').fill(connection.host)
    await page.getByLabel('Staging Port').fill(connection.port)
    await page.getByLabel('Staging Database').fill(stagingDatabase)
    await page.getByLabel('Staging User').fill(connection.user)
    await page.getByLabel('Staging Password').fill(connection.password)

    await page.getByRole('button', { name: 'Stage rows' }).click()
    await expect(page.getByText(/Staged 2 rows in staging_/)).toBeVisible()

    // The script only needs a target and a project path; generating it never
    // touches the project.
    await page.getByLabel('Project path (.mpr)').fill('e2e-target.mpr')
    await page.getByRole('button', { name: 'Show script' }).click()

    const mdlField = page.getByLabel('Generated MDL')
    await expect(mdlField).toBeVisible()
    const mdl = await mdlField.inputValue()

    // The MDL carries the staging DSN (credentials), so every assertion is a
    // boolean: a failing value matcher would echo the script into the output.
    const stagingTable = `staging_${entity.replace(/[^A-Za-z0-9_]/g, '_')}`
    const target = entity
      .split('.')
      .map((part) => `"${part.replace(/"/g, '""')}"`)
      .join('.')

    expect(mdl.startsWith('mdl 1;')).toBe(true)
    expect(mdl.includes('as source;')).toBe(true)
    expect(mdl.includes('import from source query')).toBe(true)
    expect(mdl.includes(stagingTable)).toBe(true)
    expect(mdl.includes(`into ${target}`)).toBe(true)
    expect(mdl.includes(attribute)).toBe(true)
    expect(mdl.includes('batch 500;')).toBe(true)
  })
})
